/**
 * Typed fetch client for the gateway HTTP API (ROUTES in @cm/shared api.ts).
 * fetch is injectable (browsers, Node 22, tests). Receipts are batched client-side and flushed on size or timer.
 *
 * The room id contains ":", "/" and possibly "#", so it is sent percent-encoded as ONE path segment
 * (encodeURIComponent). The gateway must decode the :roomId segment.
 */

import {
  type ConsistencyProof,
  type InclusionProof,
  type RoomProofsResponse,
  type TreeHead,
  AUTH_HEADER,
  BEARER_PREFIX,
  ED25519_PUBKEY_RE,
  MAX_RECEIPTS_PER_BATCH,
  ORG_ID_RE,
  ORG_REVOKE_ALL,
  ROUTES,
  WRITE_FLUSH_INTERVAL_MS,
  roomProofsPath,
  roomRoute,
  signOrgRevocation,
  toBase64Url,
  type OrgRevocation,
  type OrgRevocationRequestBody,
  type VerificationChallenge,
  type ApiErrorBody,
  type ApiErrorCode,
  type Claim,
  type Digest,
  type ReceiptInput,
  type RoomMetrics,
  type RoomStatus,
  type WsTicketResponse,
  type ReceiptsRequestBody,
  type StageRequestBody,
  type VerifyCompleteRequestBody,
  type VerifyRequestBody,
  type VerifyStartRequestBody,
} from "@cm/shared";

export type GatewayResult<T> =
  | { ok: true; status: number; value: T }
  | { ok: false; status: number; error: ApiErrorCode; path?: string };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface GatewayClientOptions {
  /** e.g. "https://gateway.example.com" (no trailing slash needed). */
  baseUrl: string;
  /** Agent token (bearer). Called per request so rotation is picked up. Optional for public digest reads. */
  getToken?: () => string | undefined | Promise<string | undefined>;
  fetch?: FetchLike;
  timers?: TimerApi;
  /** Flush receipts when this many are queued for a room (clamped to MAX_RECEIPTS_PER_BATCH). Default 20. */
  receiptBatchSize?: number;
  /** Flush receipts this long after the first one is queued. Default WRITE_FLUSH_INTERVAL_MS. */
  receiptFlushMs?: number;
  /** Max receipts held in memory per room while the gateway is unreachable. Default 500. */
  maxPendingReceipts?: number;
  onReceiptFlushError?: (roomId: string, error: ApiErrorCode, dropped: number) => void;
}

export type DigestFetch = { notModified: true } | { notModified: false; digest: Digest };

export interface SignedReceipt {
  receipt: ReceiptInput;
  sig: string;
}

export interface GatewayClient {
  /**
   * GET digest. `held`: the digest version you already hold, sent as If-None-Match (304 when unchanged).
   * `version`: fetch exactly that (immutable, CDN-cacheable) version via ?v=, e.g. after a digest_changed frame.
   */
  getDigest(roomId: string, opts?: { version?: number; held?: number }): Promise<GatewayResult<DigestFetch>>;
  /** GET status (counts only). */
  status(roomId: string): Promise<GatewayResult<RoomStatus>>;
  /** GET room metrics (counts only, dashboard). */
  roomMetrics(roomId: string): Promise<GatewayResult<RoomMetrics>>;
  /** POST ws-ticket (bearer): a single-use ticket for one WebSocket upgrade, valid <= 60 s. */
  wsTicket(roomId: string): Promise<GatewayResult<WsTicketResponse>>;
  stage(roomId: string, claim: Claim, sig: string): Promise<GatewayResult<{ status: "accepted" }>>;
  /** Queue a signed receipt; flushed on size or timer. */
  queueReceipt(roomId: string, item: SignedReceipt): void;
  /** Send everything queued now (one request per room). */
  flushReceipts(): Promise<void>;
  pendingReceipts(roomId?: string): number;
  /**
   * POST /v1/principals/verify: start verification binding the org's own public key (`pubkey` is required). The
   * challenge carries `nonce`; check it with challengeCommitsToKey (@cm/shared) before publishing the record.
   */
  verify(body: VerifyStartRequestBody): Promise<GatewayResult<VerificationChallenge>>;
  /** POST /v1/principals/verify/complete: the gateway checks the published record and binds the key. */
  verifyComplete(body: VerifyCompleteRequestBody): Promise<GatewayResult<{ verified: boolean; pubkey: string | null }>>;
  /** POST /v1/principals/revoke with an org-signed revocation (see buildOrgRevocation). */
  revoke(body: OrgRevocationRequestBody): Promise<GatewayResult<{ revoked: boolean }>>;
  /** GET /v1/log/head: the signed tree head. Shape-checked only; verify it with verifyTreeHead against a PINNED key. */
  logHead(): Promise<GatewayResult<TreeHead>>;
  /** GET /v1/log/consistency?from=&to=. Shape-checked only; verify with verifyConsistency. */
  logConsistency(from: number, to: number): Promise<GatewayResult<ConsistencyProof>>;
  /** GET /v1/log/proof?claim=. Shape-checked only; verify with verifyInclusionProof against a verified head. */
  logProof(claimId: string): Promise<GatewayResult<InclusionProof>>;
  /** GET /v1/rooms/:roomId/proofs: batch inclusion proofs for all active claims in the room's digest. Public, no auth. */
  roomProofs(roomId: string): Promise<GatewayResult<RoomProofsResponse>>;
  /** Stop timers. Does not flush; call flushReceipts first if needed. */
  close(): void;
}

/** Same as @cm/shared roomRoute: the room id percent-encoded as ONE path segment. */
export function roomPath(template: string, roomId: string): string {
  return roomRoute(template, roomId);
}

/**
 * Build an org-signed revocation (shared/sign.ts signOrgRevocation) for POST /v1/principals/revoke. `target` is an
 * agent public key, or ORG_REVOKE_ALL to reject every token issued before `now`. The org private key (base64url
 * PKCS#8) is used locally and never sent.
 */
export async function buildOrgRevocation(
  orgPrivateKey: string,
  o: { org: string; target: string; now?: number; nonce?: string },
): Promise<OrgRevocationRequestBody> {
  if (!ORG_ID_RE.test(o.org)) throw new Error("bad org");
  if (o.target !== ORG_REVOKE_ALL && !ED25519_PUBKEY_RE.test(o.target)) throw new Error("bad target");
  const revocation: OrgRevocation = {
    v: 1,
    op: "revoke",
    org: o.org,
    target: o.target,
    ts: o.now ?? Date.now(),
    nonce: o.nonce ?? toBase64Url(crypto.getRandomValues(new Uint8Array(24))),
  };
  return { revocation, sig: await signOrgRevocation(revocation, orgPrivateKey) };
}

function isDigest(v: unknown): v is Digest {
  if (typeof v !== "object" || v === null) return false;
  const d = v as Record<string, unknown>;
  return typeof d.room === "string" && Number.isInteger(d.digest_version) && Array.isArray(d.claims);
}

export function createGatewayClient(opts: GatewayClientOptions): GatewayClient {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const doFetch: FetchLike = opts.fetch ?? ((i, init) => fetch(i, init));
  const timers: TimerApi = opts.timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const batchSize = Math.max(1, Math.min(MAX_RECEIPTS_PER_BATCH, opts.receiptBatchSize ?? 20));
  const flushMs = opts.receiptFlushMs ?? WRITE_FLUSH_INTERVAL_MS;
  const maxPending = Math.max(1, opts.maxPendingReceipts ?? 500);

  async function request(
    method: string,
    path: string,
    init: { body?: unknown; headers?: Record<string, string>; auth?: boolean } = {},
  ): Promise<{ status: number; res: Response | null }> {
    const headers: Record<string, string> = { accept: "application/json", ...init.headers };
    if (init.auth !== false) {
      const token = await opts.getToken?.();
      if (token) headers[AUTH_HEADER] = BEARER_PREFIX + token;
    }
    let body: string | undefined;
    if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers["content-type"] = "application/json";
    }
    try {
      const res = await doFetch(base + path, { method, headers, body });
      return { status: res.status, res };
    } catch {
      return { status: 0, res: null };
    }
  }

  async function failure(status: number, res: Response | null): Promise<{ ok: false; status: number; error: ApiErrorCode; path?: string }> {
    if (res === null) return { ok: false, status: 0, error: "unavailable" };
    let body: Partial<ApiErrorBody> = {};
    try {
      body = (await res.json()) as Partial<ApiErrorBody>;
    } catch {
      /* not JSON */
    }
    const fallback: ApiErrorCode =
      status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 404 ? "not_found" : status === 413 ? "payload_too_large" : status === 429 ? "quota_exceeded" : status >= 500 ? "unavailable" : "internal";
    const out: { ok: false; status: number; error: ApiErrorCode; path?: string } = {
      ok: false,
      status,
      error: typeof body.error === "string" ? body.error : fallback,
    };
    if (typeof body.path === "string") out.path = body.path;
    return out;
  }

  async function getJson<T>(
    path: string,
    valid: (v: unknown) => boolean,
    init: { auth?: boolean } = {},
  ): Promise<GatewayResult<T>> {
    const { status, res } = await request("GET", path, init);
    if (res === null) return failure(0, null);
    if (status !== 200) return failure(status, res);
    try {
      const v: unknown = await res.json();
      if (valid(v)) return { ok: true, status, value: v as T };
    } catch {
      /* fallthrough */
    }
    return { ok: false, status, error: "internal" };
  }

  /** POST an unauthenticated principal route (no bearer: DNS / GitHub / the org signature are the authority). */
  async function postPublic<T>(path: string, body: unknown, valid: (v: unknown) => boolean): Promise<GatewayResult<T>> {
    let res: Response;
    try {
      res = await doFetch(base + path, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      return failure(0, null);
    }
    if (res.status < 200 || res.status >= 300) return failure(res.status, res);
    try {
      const v: unknown = await res.json();
      if (valid(v)) return { ok: true, status: res.status, value: v as T };
    } catch {
      /* fallthrough */
    }
    return { ok: false, status: res.status, error: "internal" };
  }

  // -- receipts ---------------------------------------------------------------------------------
  const queues = new Map<string, SignedReceipt[]>();
  const inflight = new Map<string, Promise<void>>();
  let timer: unknown = null;

  function schedule(): void {
    if (timer !== null) return;
    timer = timers.setTimeout(() => {
      timer = null;
      void flushReceipts();
    }, flushMs);
  }

  async function flushRoom(roomId: string): Promise<void> {
    const prev = inflight.get(roomId);
    if (prev) await prev;
    const run = (async () => {
      for (;;) {
        const q = queues.get(roomId);
        if (!q || q.length === 0) return;
        const batch = q.splice(0, MAX_RECEIPTS_PER_BATCH);
        const bodyObj: ReceiptsRequestBody = { receipts: batch };
        const { status, res } = await request("POST", roomPath(ROUTES.receipts, roomId), { body: bodyObj });
        if (res !== null && status >= 200 && status < 300) continue;
        const f = await failure(status, res);
        const retryable = status === 0 || status === 429 || status >= 500;
        if (retryable) {
          const cur = queues.get(roomId) ?? [];
          const merged = [...batch, ...cur];
          const dropped = Math.max(0, merged.length - maxPending);
          queues.set(roomId, merged.slice(dropped));
          if (dropped > 0) opts.onReceiptFlushError?.(roomId, f.error, dropped);
          schedule();
          return;
        }
        opts.onReceiptFlushError?.(roomId, f.error, batch.length);
      }
    })();
    inflight.set(roomId, run);
    try {
      await run;
    } finally {
      if (inflight.get(roomId) === run) inflight.delete(roomId);
    }
  }

  async function flushReceipts(): Promise<void> {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
    await Promise.all([...queues.keys()].map((r) => flushRoom(r)));
  }

  return {
    async getDigest(roomId, o = {}) {
      const headers: Record<string, string> = {};
      let path = roomPath(ROUTES.digest, roomId);
      if (o.version !== undefined) path += `?v=${encodeURIComponent(String(o.version))}`;
      if (o.held !== undefined) headers["if-none-match"] = `"${o.held}"`;
      const { status, res } = await request("GET", path, { headers });
      if (res === null) return failure(0, null);
      if (status === 304) return { ok: true, status, value: { notModified: true } };
      if (status !== 200) return failure(status, res);
      let json: unknown;
      try {
        json = await res.json();
      } catch {
        return { ok: false, status, error: "internal" };
      }
      if (!isDigest(json)) return { ok: false, status, error: "internal" };
      return { ok: true, status, value: { notModified: false, digest: json } };
    },

    async status(roomId) {
      return getJson<RoomStatus>(roomPath(ROUTES.status, roomId), (v) => typeof (v as RoomStatus)?.active_claims === "number");
    },

    async logHead() {
      return getJson<TreeHead>(
        ROUTES.logHead,
        (v) => {
          const h = v as TreeHead;
          return !!h && Number.isSafeInteger(h.tree_size) && typeof h.root === "string" && typeof h.log_key === "string" && typeof h.sig === "string" && Number.isSafeInteger(h.at);
        },
        { auth: false },
      );
    },

    async logConsistency(from, to) {
      return getJson<ConsistencyProof>(
        `${ROUTES.logConsistency}?from=${encodeURIComponent(String(from))}&to=${encodeURIComponent(String(to))}`,
        (v) => {
          const p = v as ConsistencyProof;
          return !!p && Array.isArray(p.path) && typeof p.from_root === "string" && typeof p.to_root === "string";
        },
        { auth: false },
      );
    },

    async logProof(claimId) {
      return getJson<InclusionProof>(
        `${ROUTES.logProof}?claim=${encodeURIComponent(claimId)}`,
        (v) => {
          const p = v as InclusionProof;
          return !!p && typeof p.claim_id === "string" && Array.isArray(p.audit_path) && typeof p.root === "string";
        },
        { auth: false },
      );
    },

    async roomProofs(roomId) {
      return getJson<RoomProofsResponse>(
        roomProofsPath(roomId),
        (v) => {
          const r = v as RoomProofsResponse;
          return (
            !!r &&
            Number.isSafeInteger(r.digest_version) &&
            !!r.head &&
            Number.isSafeInteger(r.head.tree_size) &&
            typeof r.head.root === "string" &&
            typeof r.head.log_key === "string" &&
            typeof r.head.sig === "string" &&
            Number.isSafeInteger(r.head.at) &&
            !!r.proofs &&
            typeof r.proofs === "object" &&
            !Array.isArray(r.proofs)
          );
        },
        { auth: false },
      );
    },

    async roomMetrics(roomId) {
      return getJson<RoomMetrics>(roomPath(ROUTES.roomMetrics, roomId), (v) => typeof (v as RoomMetrics)?.exposure === "object");
    },

    async wsTicket(roomId) {
      const { status, res } = await request("POST", roomPath(ROUTES.wsTicket, roomId), { body: {} });
      if (res === null) return failure(0, null);
      if (status !== 200) return failure(status, res);
      try {
        const v = (await res.json()) as WsTicketResponse;
        if (typeof v?.ticket === "string" && Number.isFinite(v.expires_at)) return { ok: true, status, value: v };
      } catch {
        /* fallthrough */
      }
      return { ok: false, status, error: "internal" };
    },

    async stage(roomId, claim, sig) {
      const body: StageRequestBody = { claim, sig };
      const { status, res } = await request("POST", roomPath(ROUTES.stage, roomId), { body });
      if (res === null) return failure(0, null);
      if (status !== 202 && status !== 200) return failure(status, res);
      return { ok: true, status, value: { status: "accepted" } };
    },

    queueReceipt(roomId, item) {
      let q = queues.get(roomId);
      if (!q) queues.set(roomId, (q = []));
      q.push(item);
      if (q.length > maxPending) q.splice(0, q.length - maxPending);
      if (q.length >= batchSize) {
        if (timer !== null) {
          timers.clearTimeout(timer);
          timer = null;
        }
        void flushRoom(roomId);
      } else schedule();
    },

    flushReceipts,

    pendingReceipts(roomId) {
      if (roomId !== undefined) return queues.get(roomId)?.length ?? 0;
      let n = 0;
      for (const q of queues.values()) n += q.length;
      return n;
    },

    async verify(body) {
      return postPublic<VerificationChallenge>(
        ROUTES.verify,
        body,
        (v) => typeof (v as VerificationChallenge)?.record_value === "string" && typeof (v as VerificationChallenge).org_id === "string",
      );
    },

    async verifyComplete(body) {
      return postPublic<{ verified: boolean; pubkey: string | null }>(
        ROUTES.verifyComplete,
        body,
        (v) => typeof (v as { verified?: unknown })?.verified === "boolean",
      );
    },

    async revoke(body) {
      return postPublic<{ revoked: boolean }>(ROUTES.revoke, body, (v) => typeof (v as { revoked?: unknown })?.revoked === "boolean");
    },

    close() {
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
  };
}
