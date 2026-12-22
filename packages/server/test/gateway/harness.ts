/** Fake Env with stub DOs, real Ed25519 tokens / signatures from @cm/shared. */

import {
  generateKeyPair,
  signAgentToken,
  signClaim,
  signReceipt,
  verifyAgentToken,
  type AgentTokenPayload,
  type Claim,
  type Digest,
  type ReceiptInput,
} from "@cm/shared";
import type { Env } from "../../src/env";

export const ROOM_ID = "web:docs.stripe.com/quickstart";
export const H1 = "9f2c".padEnd(64, "0");
export const H2 = "3b7a".padEnd(64, "1");
export const CLAIM_ID = "clm_01J0000000000000000000000Z";

export function claim(over: Partial<Claim> = {}): Claim {
  return {
    claim_id: CLAIM_ID,
    room: ROOM_ID,
    section_hash: H1,
    version_range: ">=5.0.0 <6",
    error_sig: H2,
    error_norm: "http 400 missing_header idempotency-key post /v2/charge",
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
    evidence: { before_status: 400, after_status: 200 },
    risk_tier: 1,
    ...over,
  } as Claim;
}

export function digest(version = 3): Digest {
  return {
    room: ROOM_ID,
    digest_version: version,
    generated_at: 1,
    claims: [
      {
        claim_id: CLAIM_ID,
        cluster_id: "cl_1",
        error_sig: H2,
        section_hash: H1,
        version_range: ">=5.0.0 <6",
        kind: "add_header",
        fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
        risk_tier: 1,
        state: "active",
        principals: 3,
        vendors: 2,
        evidence: { before_status: 400, after_status: 200 },
        promoted_at: 1,
        log_index: 0,
      },
    ],
  };
}

export interface Calls {
  room: { method: string; args: unknown[] }[];
  principal: { method: string; args: unknown[] }[];
  log: { method: string; args: unknown[] }[];
  roomFetch: Request[];
}

export interface World {
  env: Env;
  calls: Calls;
  org: string;
  orgKeys: { publicKey: string; privateKey: string };
  agentKeys: { publicKey: string; privateKey: string };
  token: string;
  state: { quotaOk: boolean; digestVersion: number; failOnce: boolean; noLogKey: boolean; keyRetired?: boolean };
  roomName: string[];
  principalName: string[];
}

const ctxStub = (): ExecutionContext =>
  ({ waitUntil: (p: Promise<unknown>) => void p.catch(() => undefined), passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;
export const ctx = ctxStub;

export async function makeWorld(adapter: "cloudflare" | "workerd" = "workerd"): Promise<World> {
  const org = "gh:acme";
  const orgKeys = await generateKeyPair();
  const agentKeys = await generateKeyPair();
  const now = Date.now();
  const payload: AgentTokenPayload = {
    v: 1,
    org,
    agent_key: agentKeys.publicKey,
    harness: "claude-code",
    vendor: "anthropic",
    iat: now,
    exp: now + 3600_000,
  };
  const token = await signAgentToken(payload, orgKeys.privateKey);
  const calls: Calls = { room: [], principal: [], log: [], roomFetch: [] };
  const state: World["state"] = { quotaOk: true, digestVersion: 3, failOnce: false, noLogKey: false };
  const roomName: string[] = [];
  const principalNameList: string[] = [];

  const room = {
    digest: async () => {
      calls.room.push({ method: "digest", args: [] });
      return digest(state.digestVersion);
    },
    stage: async (...args: unknown[]) => {
      calls.room.push({ method: "stage", args });
      if (state.failOnce) {
        state.failOnce = false;
        throw new Error("rpc failed");
      }
      return { accepted: true };
    },
    receipts: async (...args: unknown[]) => void calls.room.push({ method: "receipts", args }),
    status: async () => {
      calls.room.push({ method: "status", args: [] });
      return { room: ROOM_ID, agents_seen_week: 4, active_claims: 1 };
    },
    metrics: async () => {
      calls.room.push({ method: "metrics", args: [] });
      return {
        room: ROOM_ID,
        digest_version: state.digestVersion,
        claims: { active: 1, contested: 0, stale_reverify: 0, retired: 0 },
        receipts: { resolved: 0, failed: 0 },
        presence: { people: 0, agents: 0 },
        agents_seen_week: 4,
        recent: [],
        exposure: { digests_built: 1, entries_checked: 1, exposed: 0 },
      };
    },
    issueWsTicket: async (...args: unknown[]) => {
      calls.room.push({ method: "issueWsTicket", args });
      return { ticket: "T".repeat(43), expires_at: Date.now() + 60_000 };
    },
    fetch: async (req: Request) => {
      calls.roomFetch.push(req);
      return new Response("ws-stub", { status: 200 });
    },
  };
  const principal = {
    verifyAgent: async (t: string) => {
      calls.principal.push({ method: "verifyAgent", args: [t] });
      const p = await verifyAgentToken(t, orgKeys.publicKey);
      return p ? { org: p.org, harness: p.harness, vendor: p.vendor } : null;
    },
    chargeQuota: async (...args: unknown[]) => {
      calls.principal.push({ method: "chargeQuota", args });
      return state.quotaOk;
    },
    startVerification: async (...args: unknown[]) => {
      calls.principal.push({ method: "startVerification", args });
      return { org_id: "dns:acme.dev", method: "dns_txt", record_value: "cm-verify=abc", expires_at: 1 };
    },
    completeVerification: async (pubkey: string, ...rest: unknown[]) => {
      calls.principal.push({ method: "completeVerification", args: [pubkey, ...rest] });
      return state.keyRetired ? { verified: true, pubkey: orgKeys.publicKey } : { verified: true, pubkey };
    },
    bindVerifiedKey: async (pubkey: string, method: string, opIdArg: string) => {
      calls.principal.push({ method: "bindVerifiedKey", args: [pubkey, method, opIdArg] });
      return state.keyRetired ? { verified: true, pubkey: orgKeys.publicKey } : { verified: true, pubkey };
    },
  };
  const noKey = () => {
    // What LogDO's LogKeyError looks like after crossing the RPC boundary.
    if (state.noLogKey) throw new Error("LOG_SIGNING_KEY is missing or malformed");
  };
  const log = {
    head: async () => {
      noKey();
      return { tree_size: 5, root: "ab".repeat(32), at: 1, log_key: "K".repeat(43), sig: "S".repeat(86) };
    },
    consistency: async (from: number, to: number) => {
      noKey();
      calls.log.push({ method: "consistency", args: [from, to] });
      return to > 5 ? null : { from_size: from, to_size: to, from_root: "a", to_root: "b", path: [] };
    },
    entry: async (i: number) => (i === 0 ? { index: 0, leaf_hash: "x", event: {}, appended_at: 1 } : null),
    findProof: async (id: string) => (id === CLAIM_ID ? { claim_id: id } : null),
    proofs: async (ids: string[]) => Object.fromEntries(ids.filter((id) => id === CLAIM_ID).map((id) => [id, { claim_id: id }])),
  };
  const ns = (stub: object, record?: string[]) => ({
    idFromName: (n: string) => {
      record?.push(n);
      return n;
    },
    get: () => stub,
  });
  const env = {
    ADAPTER: adapter,
    ...(adapter === "workerd" ? { TRUSTED_PROXIES: "198.51.100.80" } : {}),
    ROOM: ns(room, roomName),
    PRINCIPAL: ns(principal, principalNameList),
    LOG: ns(log),
  } as unknown as Env;
  return { env, calls, org, orgKeys, agentKeys, token, state, roomName, principalName: principalNameList };
}

export const sign = (w: World, c: Claim) => signClaim(c, w.agentKeys.privateKey);
export const signRcpt = (w: World, r: ReceiptInput) => signReceipt(r, w.agentKeys.privateKey);

export function post(path: string, body: unknown, token?: string, extra: Record<string, string> = {}): Request {
  return new Request("https://gw.test" + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...extra },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
export const get = (path: string, headers: Record<string, string> = {}) =>
  new Request("https://gw.test" + path, { headers });

export const enc = encodeURIComponent;
