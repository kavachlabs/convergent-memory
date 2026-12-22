/**
 * Dream worker entry. Surfaces, for both targets (no Queues, no KV):
 *  - `POST /events`    PromotionEvents from the rooms worker's events adapter. Accepted only when they verify
 *                      against the transparency log (leaf at log_index == the event's canonical leaf hash).
 *  - `POST /receipts`  ReceiptBatch from the Room DO's receipt flush; every agent signature and agent token is
 *                      re-verified (the token against the org's public key, RoomsService.orgPublicKeys, N7).
 *  - `POST /candidates` CandidateBatch (N1): a promoted claim's private candidate list, accepted only when it matches
 *                      the candidates_commitment of the already-ingested promotion (409 until then).
 *  - `POST /run`       run a scheduled pass now (`?job=nightly|digest`). Self-hosted, an external cron (systemd
 *                      timer / k8s CronJob) calls it; on Cloudflare `scheduled` does the same from cron triggers.
 *  - `GET|POST /draft-prs` read-only deterministic Docs-PR previews rendered via `docsPr/template.ts` over active
 *                      converged claims in `store` (zero external GitHub API calls).
 *  - `scheduled`       Cloudflare cron: digest warming (frequent) and the nightly pass.
 * All authenticated routes fail closed: /events, /receipts and /candidates need EVENTS_TOKEN; /run and /draft-prs
 * need RUN_TOKEN, compared in constant time; with the token unset the route answers 503 and does nothing.
 *
 * The worker never promotes and never reads staging. RPCs it calls on the rooms worker (RoomsService):
 * retireBySection / retireMerged, digest warming, setReputation, computeReputation, counts-only failureStats and
 * the daily publishRoot. Transport: the ROOMS service binding on Cloudflare; self-hosted, HTTP to ROOMS_URL with
 * ROOMS_RPC_TOKEN (transport.ts). Log reads (event verification): the ROOMS_HTTP service binding on Cloudflare,
 * else GET {ROOMS_URL}/v1/log/{index}.
 */

import { ingestCandidates, ingestEvent, ingestReceipts, type IngestResult } from "./graph/ingest";
import { SqlGraphStore, createD1GraphStore, createPostgresGraphStore, type D1Like, type PgQuery } from "./graph/sql";
import type { GraphStore } from "./graph/types";
import { httpLogReader, isIgnoredLogEvent, parseEventEnvelope, verifyEventInLog, type LogReader } from "./events";
import { candidateCommitmentOf, parseCandidateBatch, parseReceiptBatch, verifyReceiptBatch, type OrgKeyRecord } from "./receipts";
import { httpRoomsRpc } from "./transport";
import { DEFAULT_ALLOWLIST, type Allowlist } from "@cm/client-core";
import { precomputeDigests, selectHotRooms } from "./jobs/digests";
import { generalise, applyProposal, pendingProposals, type PromotedClaimView } from "./jobs/generalise";
import { fetchPageGuarded, listSectionRefs, retireStale } from "./jobs/retire";
import { nightlyReputation, type ReputationEdge, type ReputationResult, type ReputationRun } from "./jobs/reputation";
import { createHttpSandboxRunner, sandboxProbe, type SandboxRunner } from "./jobs/sandbox";
import { mineFailures, type FailureClusterStat, type GapReport } from "./jobs/failures";
import type { ModelProvider } from "./provider";
import { createHttpModelProvider } from "./provider";
import { buildDraftPrPreviews } from "./docsPr/flow";
import { DocsPrError, REPO_RE, SAFE_VALUE_RE } from "./docsPr/template";

/**
 * RPC surface of the "rooms" worker: `RoomsService` (packages/server/src/rooms-service.ts), bound as
 * `services: [{ binding: "ROOMS", service: "rooms", entrypoint: "RoomsService" }]`.
 */
export interface RoomsRpc {
  retireBySection(room: string, sectionHash: string, opId: string): Promise<number>;
  retireMerged(room: string, sectionHash: string, opId: string): Promise<number>;
  /** Operator path only; the dream worker does not call it (rooms sandbox-check their own clusters). */
  markSandboxPassed?(room: string, clusterId: string, opId: string): Promise<boolean>;
  /** Fetch (and thereby cache) the room's digest. */
  warmDigest(room: string): Promise<void>;
  setReputation(org: string, score: number, cluster: string, opId: string, attest?: string): Promise<boolean | void>;
  /** `principals` (N5): every org the graph knows, so orgs absent from the edges get an explicit (zero) score. */
  computeReputation?(edges: ReputationEdge[], principals?: string[]): Promise<ReputationResult>;
  /** N7: bound org public keys (null = unknown / unverified), to verify forwarded agent tokens. Without it /receipts answers 503. */
  orgPublicKeys?(orgs: string[]): Promise<Record<string, OrgKeyRecord>>;
  /** Counts-only stats of the given rooms' staging (never claim content). */
  failureStats?(rooms: string[]): Promise<FailureClusterStat[]>;
  /** Daily tree-head publication of the transparency log. */
  publishRoot?(): Promise<{ head: { tree_size: number; root: string; at: number }; payload: string; published?: boolean }>;
}

/** Minimal fetch-only service binding (Cloudflare `Fetcher`). */
export interface FetchBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface DreamEnv {
  /** Cloudflare: service binding to the rooms worker's RoomsService entrypoint. */
  ROOMS?: RoomsRpc;
  /** Cloudflare: service binding to the rooms worker's default (gateway) entrypoint, for GET /v1/log/{index}. */
  ROOMS_HTTP?: FetchBinding;
  /** Self-hosted: base URL of the rooms gateway (cluster LB), for /v1/internal/rooms/* and /v1/log/*. */
  ROOMS_URL?: string;
  /** Self-hosted: bearer for /v1/internal/rooms/* (same value as the rooms worker's ROOMS_RPC_TOKEN). */
  ROOMS_RPC_TOKEN?: string;
  /** Bearer an external cron presents on POST /run. Unset = /run refused. */
  RUN_TOKEN?: string;
  /** D1 graph database (Cloudflare). */
  GRAPH_DB?: D1Like;
  /** Self-hosted: HTTP SQL proxy for Postgres, POST {sql, params} -> {rows, rowCount}. */
  PG_HTTP_URL?: string;
  PG_HTTP_TOKEN?: string;
  /** Bearer the rooms worker's events adapter presents on POST /events and /receipts. Unset = both refused. */
  EVENTS_TOKEN?: string;
  SANDBOX_URL?: string;
  SANDBOX_TOKEN?: string;
  MODEL_API_URL?: string;
  MODEL_API_KEY?: string;
}

export interface DreamDeps {
  store: GraphStore;
  rooms: RoomsRpc;
  fetch: typeof fetch;
  sandbox?: SandboxRunner;
  model?: ModelProvider;
  eventsToken?: string;
  /** Bearer for POST /run. */
  runToken?: string;
  /** Transparency-log reader for event verification. Without it /events refuses everything (fail closed). */
  log?: LogReader;
  /** Origins the retire job may fetch. Default: the published client-core allowlist. */
  allowlist?: Allowlist;
  now: () => number;
  /** Hook for reports (gap reports). Default: discarded. */
  publishGapReport?: (r: GapReport) => Promise<void>;
  /** Section hashes of a fetched page; default client-core htmlSectionHashes. */
  pageHashes?: (html: string) => Promise<string[]>;
}

export const DIGEST_CRON = "*/30 * * * *";
export const NIGHTLY_CRON = "17 3 * * *";

export function pgHttpQuery(url: string, token: string | undefined, f: typeof fetch): PgQuery {
  return async (sql, params) => {
    const res = await f(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ sql, params }),
    });
    if (!res.ok) throw new Error(`pg proxy returned ${res.status}`);
    return (await res.json()) as { rows: Record<string, unknown>[]; rowCount?: number };
  };
}

export function storeFromEnv(env: DreamEnv, f: typeof fetch = fetch): SqlGraphStore {
  if (env.GRAPH_DB) return createD1GraphStore(env.GRAPH_DB);
  if (env.PG_HTTP_URL) return createPostgresGraphStore(pgHttpQuery(env.PG_HTTP_URL, env.PG_HTTP_TOKEN, f));
  throw new Error("dream worker needs GRAPH_DB (D1) or PG_HTTP_URL");
}

/** RoomsService transport: the ROOMS binding (Cloudflare), else HTTP to ROOMS_URL with ROOMS_RPC_TOKEN (self-hosted). */
export function roomsFromEnv(env: DreamEnv, f: typeof fetch = fetch): RoomsRpc {
  if (env.ROOMS) return env.ROOMS;
  if (env.ROOMS_URL && env.ROOMS_RPC_TOKEN) return httpRoomsRpc(env.ROOMS_URL, env.ROOMS_RPC_TOKEN, f);
  throw new Error("dream worker needs the ROOMS binding (Cloudflare) or ROOMS_URL + ROOMS_RPC_TOKEN (self-hosted)");
}

/** Log reader: the ROOMS_HTTP binding (Cloudflare), else ROOMS_URL (self-hosted). Undefined if neither is set. */
export function logFromEnv(env: DreamEnv, f: typeof fetch = fetch): LogReader | undefined {
  if (env.ROOMS_HTTP) {
    const b = env.ROOMS_HTTP;
    return httpLogReader("https://rooms.internal", ((i: RequestInfo | URL, init?: RequestInit) => b.fetch(i, init)) as typeof fetch);
  }
  if (env.ROOMS_URL) return httpLogReader(env.ROOMS_URL, f);
  return undefined;
}

export function depsFromEnv(env: DreamEnv): DreamDeps {
  const f: typeof fetch = (...a) => fetch(...a);
  const log = logFromEnv(env, f);
  return {
    store: storeFromEnv(env),
    rooms: roomsFromEnv(env, f),
    fetch: f,
    ...(env.SANDBOX_URL
      ? { sandbox: createHttpSandboxRunner({ url: env.SANDBOX_URL, ...(env.SANDBOX_TOKEN ? { token: env.SANDBOX_TOKEN } : {}) }) }
      : {}),
    ...(env.MODEL_API_URL ? { model: createHttpModelProvider({ url: env.MODEL_API_URL, ...(env.MODEL_API_KEY ? { apiKey: env.MODEL_API_KEY } : {}) }) } : {}),
    ...(env.EVENTS_TOKEN ? { eventsToken: env.EVENTS_TOKEN } : {}),
    ...(env.RUN_TOKEN ? { runToken: env.RUN_TOKEN } : {}),
    ...(log ? { log } : {}),
    now: Date.now,
  };
}

// ---------------------------------------------------------------------------------------------
// Scheduled passes
// ---------------------------------------------------------------------------------------------

export async function runDigestPass(deps: DreamDeps, limit = 50) {
  const rooms = await selectHotRooms(deps.store, limit);
  return precomputeDigests(rooms, (r) => deps.rooms.warmDigest(r));
}

export function promotedViews(nodes: Awaited<ReturnType<GraphStore["nodesByType"]>>): PromotedClaimView[] {
  const out: PromotedClaimView[] = [];
  for (const n of nodes) {
    const p = n.props;
    if (typeof p.room !== "string" || typeof p.error_sig !== "string" || typeof p.kind !== "string" || typeof p.version_range !== "string") continue;
    out.push({ claim_id: String(p.claim_id), room: p.room, error_sig: p.error_sig, version_range: p.version_range, kind: p.kind, fix: p.fix, state: String(p.state) } as PromotedClaimView);
  }
  return out;
}

export async function runNightly(deps: DreamDeps, opts: { day?: string } = {}) {
  const now = deps.now();
  const day = opts.day ?? new Date(now).toISOString().slice(0, 10);

  // 1. Retire changed sections. Only https pages of allowlisted public origins are fetched (fetchPageGuarded).
  const allowlist = deps.allowlist ?? DEFAULT_ALLOWLIST;
  const refs = await listSectionRefs(deps.store, allowlist);
  const retired = await retireStale(refs, {
    fetchSection: (ref) => fetchPageGuarded(ref.url, deps.fetch, allowlist),
    ...(deps.pageHashes ? { pageHashes: deps.pageHashes } : {}),
    retireBySection: (room, hash, opId) => deps.rooms.retireBySection(room, hash, opId),
    retireMerged: (room, hash, opId) => deps.rooms.retireMerged(room, hash, opId),
  });

  // 2. Generalise across rooms, then probe pending proposals in the external sandbox.
  const claims = await deps.store.nodesByType("Claim", { origin: "converged" });
  const proposals = await generalise(promotedViews(claims));
  let proposed = 0;
  for (const p of proposals) if (await applyProposal(deps.store, p, now)) proposed++;
  const probes = [];
  if (deps.sandbox) {
    for (const p of await pendingProposals(deps.store)) {
      probes.push({ key: p.key, outcome: await sandboxProbe(p, { runner: deps.sandbox, store: deps.store }) });
    }
  }

  // 3. Failure mining (counts only, optional RPC) over the hot rooms.
  const gapReports = deps.rooms.failureStats
    ? mineFailures(await deps.rooms.failureStats(await selectHotRooms(deps.store, 200)), { now })
    : [];
  for (const r of gapReports) await deps.publishGapReport?.(r);

  // 4. Reputation: runs every night, even with no receipt edges, so the founders get their bootstrap scores.
  const compute = deps.rooms.computeReputation?.bind(deps.rooms);
  const reputation: ReputationRun | null = compute
    ? await nightlyReputation({
        store: deps.store,
        computeReputation: compute,
        setReputation: async (o, s, c, id, attest) => {
          await deps.rooms.setReputation(o, s, c, id, attest);
        },
        ...(deps.log ? { log: deps.log } : {}),
        day,
      })
    : null;

  const digests = await runDigestPass(deps);

  // 5. Daily transparency-log root publication.
  let root: { tree_size: number; root: string } | null = null;
  if (deps.rooms.publishRoot) {
    try {
      const r = await deps.rooms.publishRoot();
      root = { tree_size: r.head.tree_size, root: r.head.root };
    } catch {
      root = null;
    }
  }

  // 6. Exercise deterministic SAFE_VALUE_RE Docs-PR template synthesis over active converged claims (zero external calls).
  const draftedPrPreviews = (await buildDraftPrPreviews(deps.store, { limit: 200 })).length;

  return { retired, proposed, probes, gapReports, reputation, digests, root, draftedPrPreviews };
}

export async function runScheduled(cron: string, deps: DreamDeps) {
  if (cron === NIGHTLY_CRON) return runNightly(deps);
  return runDigestPass(deps);
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Constant-time bearer check over SHA-256 digests (no length leak). False when `token` is unset. */
export async function bearerMatches(req: Request, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const enc = new TextEncoder();
  const got = req.headers.get("authorization") ?? "";
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(got)),
    crypto.subtle.digest("SHA-256", enc.encode(`Bearer ${token}`)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

const MAX_BODY = 2 * 1024 * 1024;

async function readBody(req: Request): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  const text = await req.text();
  if (text.length > MAX_BODY) return { ok: false, res: json({ error: "payload_too_large" }, 413) };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, res: json({ error: "bad_json" }, 400) };
  }
}

async function handleEvents(req: Request, deps: DreamDeps): Promise<Response> {
  if (!deps.log) return json({ error: "log_not_configured" }, 503);
  const body = await readBody(req);
  if (!body.ok) return body.res;
  const env = parseEventEnvelope(body.value);
  if (!env) {
    if (isIgnoredLogEvent(body.value)) return json({ applied: false, reason: "ignored" });
    return json({ error: "bad_event" }, 400);
  }
  const check = await verifyEventInLog(env.raw, env.log_index, deps.log);
  if (!check.ok) {
    // log_unavailable is transient (503: the emitter keeps the event and retries); everything else is a refusal.
    const status = check.reason === "log_unavailable" ? 503 : check.reason === "no_log_index" ? 400 : 422;
    return json({ error: "unverified_event", reason: check.reason }, status);
  }
  const r: IngestResult = await ingestEvent(deps.store, env.event, { log_index: env.log_index! });
  return json(r.applied ? { applied: true } : { applied: false, reason: r.reason });
}

async function handleReceipts(req: Request, deps: DreamDeps): Promise<Response> {
  const lookup = deps.rooms.orgPublicKeys?.bind(deps.rooms);
  // N7: no way to check the org <-> agent_key binding = refuse (503: the room keeps the batch and retries).
  if (!lookup) return json({ error: "org_keys_unavailable" }, 503);
  const body = await readBody(req);
  if (!body.ok) return body.res;
  const batch = parseReceiptBatch(body.value);
  if (!batch) return json({ error: "bad_receipts" }, 400);
  let verified;
  try {
    verified = await verifyReceiptBatch(batch, deps.now(), lookup);
  } catch {
    return json({ error: "org_keys_unavailable" }, 503);
  }
  return json({ ingested: await ingestReceipts(deps.store, verified.records), dropped: verified.dropped });
}

/** N1: a promoted claim's private candidate list -> co_converged edges, if it matches the logged commitment. */
async function handleCandidates(req: Request, deps: DreamDeps): Promise<Response> {
  const body = await readBody(req);
  if (!body.ok) return body.res;
  const batch = parseCandidateBatch(body.value);
  if (!batch) return json({ error: "bad_candidates" }, 400);
  const r = await ingestCandidates(
    deps.store,
    batch.claim_id,
    await candidateCommitmentOf(batch),
    batch.candidates.map((c) => c.org),
  );
  if (r.applied) return json({ applied: true, edges: r.edges });
  if (r.reason === "duplicate") return json({ applied: false, reason: r.reason });
  // claim_unknown: the promotion event has not been ingested yet; 409 so the room retries later.
  return json({ error: "unverified_candidates", reason: r.reason }, r.reason === "claim_unknown" ? 409 : 422);
}

const RUN_DAY_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2})?$/;

async function handleRun(url: URL, deps: DreamDeps): Promise<Response> {
  const job = url.searchParams.get("job") ?? "nightly";
  if (job === "nightly") {
    // ?day= keys the run's reputation writes (opIds are per day and org, so a second run on the same day is a no-op).
    // An operator re-run or backfill passes a distinct key: a date (YYYY-MM-DD) or a UTC time (YYYY-MM-DDTHH:MM:SS).
    const day = url.searchParams.get("day");
    if (day !== null && !RUN_DAY_RE.test(day)) return json({ error: "bad_day" }, 400);
    return json({ job, result: await runNightly(deps, day === null ? {} : { day }) });
  }
  if (job === "digest") return json({ job, result: await runDigestPass(deps) });
  return json({ error: "unknown_job" }, 400);
}

const DRAFT_PR_ALLOWED_KEYS = new Set(["repo", "room", "limit"]);

async function handleDraftPrs(req: Request, url: URL, deps: DreamDeps): Promise<Response> {
  let repo: string | undefined;
  let room: string | undefined;
  let limit = 50;

  if (req.method === "GET") {
    for (const k of url.searchParams.keys()) {
      if (!DRAFT_PR_ALLOWED_KEYS.has(k)) return json({ error: "bad_request" }, 400);
    }
    const repoParam = url.searchParams.get("repo");
    if (repoParam !== null) {
      if (!REPO_RE.test(repoParam)) return json({ error: "bad_repo" }, 400);
      repo = repoParam;
    }
    const roomParam = url.searchParams.get("room");
    if (roomParam !== null) {
      if (roomParam.length === 0 || roomParam.length > 512 || !SAFE_VALUE_RE.test(roomParam)) {
        return json({ error: "bad_room" }, 400);
      }
      room = roomParam;
    }
    const limitParam = url.searchParams.get("limit");
    if (limitParam !== null) {
      if (!/^\d+$/.test(limitParam)) return json({ error: "bad_limit" }, 400);
      const n = Number(limitParam);
      if (!Number.isInteger(n) || n < 1 || n > 200) return json({ error: "bad_limit" }, 400);
      limit = n;
    }
  } else {
    const text = await req.text();
    if (text.length > MAX_BODY) return json({ error: "payload_too_large" }, 413);
    if (text.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return json({ error: "bad_json" }, 400);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return json({ error: "bad_request" }, 400);
      }
      const obj = parsed as Record<string, unknown>;
      for (const k of Object.keys(obj)) {
        if (!DRAFT_PR_ALLOWED_KEYS.has(k)) return json({ error: "bad_request" }, 400);
      }
      if (obj.repo !== undefined) {
        if (typeof obj.repo !== "string" || !REPO_RE.test(obj.repo)) return json({ error: "bad_repo" }, 400);
        repo = obj.repo;
      }
      if (obj.room !== undefined) {
        if (typeof obj.room !== "string" || obj.room.length === 0 || obj.room.length > 512 || !SAFE_VALUE_RE.test(obj.room)) {
          return json({ error: "bad_room" }, 400);
        }
        room = obj.room;
      }
      if (obj.limit !== undefined) {
        if (typeof obj.limit !== "number" || !Number.isInteger(obj.limit) || obj.limit < 1 || obj.limit > 200) {
          return json({ error: "bad_limit" }, 400);
        }
        limit = obj.limit;
      }
    }
  }

  try {
    const previews = await buildDraftPrPreviews(deps.store, {
      ...(repo !== undefined ? { repo } : {}),
      ...(room !== undefined ? { room } : {}),
      limit,
    });
    return json({ count: previews.length, previews });
  } catch (e) {
    if (e instanceof DocsPrError) return json({ error: "bad_request" }, 400);
    throw e;
  }
}

export async function handleRequest(req: Request, deps: DreamDeps): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/healthz") return json({ ok: true });
  const route = url.pathname;
  if (
    route !== "/events" &&
    route !== "/receipts" &&
    route !== "/candidates" &&
    route !== "/run" &&
    route !== "/draft-prs"
  ) {
    return json({ error: "not_found" }, 404);
  }
  if (route === "/draft-prs") {
    if (req.method !== "GET" && req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  } else if (req.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }

  const token = route === "/run" || route === "/draft-prs" ? deps.runToken : deps.eventsToken;
  if (!token) return json({ error: "not_configured" }, 503);
  if (!(await bearerMatches(req, token))) return json({ error: "unauthorized" }, 401);

  if (route === "/events") return handleEvents(req, deps);
  if (route === "/receipts") return handleReceipts(req, deps);
  if (route === "/candidates") return handleCandidates(req, deps);
  if (route === "/draft-prs") return handleDraftPrs(req, url, deps);
  return handleRun(url, deps);
}

let schemaReady: Promise<void> | null = null;

/** Create graph tables once per isolate (D1 / Postgres). No-op for stores without a schema (memory). */
async function ensureSchema(store: GraphStore): Promise<void> {
  const s = store as Partial<SqlGraphStore>;
  if (typeof s.ensureSchema !== "function") return;
  schemaReady ??= s.ensureSchema.call(store).catch((e: unknown) => {
    schemaReady = null;
    throw e;
  });
  await schemaReady;
}

/** Build a worker from injectable deps (tests) or from env (production). */
export function createDreamWorker(make: (env: DreamEnv) => DreamDeps = depsFromEnv) {
  return {
    async fetch(req: Request, env: DreamEnv): Promise<Response> {
      const deps = make(env);
      await ensureSchema(deps.store);
      return handleRequest(req, deps);
    },
    async scheduled(controller: { cron: string }, env: DreamEnv, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
      const deps = make(env);
      const p = ensureSchema(deps.store).then(() => runScheduled(controller.cron, deps)).then(() => undefined);
      if (ctx) ctx.waitUntil(p);
      else await p;
    },
  };
}

export default createDreamWorker();
