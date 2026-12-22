/**
 * Gateway Worker. HTTP routes from section 5 (ROUTES in @cm/shared), remote MCP at /mcp, metrics.
 *
 * Auth model: every write carries `Authorization: Bearer <agent token>`, verified by the token's Principal DO
 * (signature, expiry, revocation), then the payload signature is checked against the token's agent_key
 * (src/crypto). Reads of promoted data (digest, status, room metrics, log, MCP lookup/status, healthz) are public,
 * per-IP rate-limited, and only for rooms in the published allowlist (404 otherwise). /v1/metrics is operator-only (it holds
 * counts and timing the public must not see). Public reads serve only closed, already-promoted fields or counts.
 *
 * WebSockets: the long-lived agent token is never accepted in a query string (it would land in access logs).
 * Clients either send it as a bearer header on the upgrade (Node / MCP), or first POST .../ws-ticket with the
 * bearer header and connect with `?ticket=<single-use, <=60 s, bound to room + org>` (browsers). Client-supplied
 * `x-cm-*` headers are always stripped; the gateway sets INTERNAL_HEADERS for the Room DO.
 *
 * The connection kind (presence: extension = person, mcp = agent, dashboard = not counted) is derived from the
 * authenticated token's harness (clientKindFor, review L8); `?kind=` can only lower it to "dashboard". The token's
 * iat/exp travel to the room (headers on the bearer path, stored with the ticket otherwise) so the room can close the
 * socket at expiry or after a revocation (L7).
 *
 * Log: GET /v1/log/head and /v1/log/consistency go through log/http.ts (503, not 500, without LOG_SIGNING_KEY).
 * Internal: /v1/internal/rooms/* is RoomsService over HTTP for the self-hosted dream worker (adapters/rooms-http.ts,
 * 404 unless ROOMS_RPC_TOKEN is set).
 *
 * Room ids travel percent-encoded as ONE path segment and are decoded here.
 */

import {
  CLAIM_ID_RE,
  CLIENT_KINDS,
  INTERNAL_HEADERS,
  ROUTES,
  WS_TICKET_RE,
  clientKindFor,
  logShardFor,
  logShardName,
  parseJson,
  parseRoomId,
  type ClientKind,
  type Digest,
  type InclusionProof,
  type RoomProofsResponse,
} from "@cm/shared";
import { isRoomAllowed } from "@cm/client-core";
import { getDigestCached, getStatusCached } from "../adapters/cache";
import { handleRoomsRpc, ROOMS_RPC_PREFIX } from "../adapters/rooms-http";
import { handleLogConsistency, handleLogHead, isLogKeyError } from "../log/http";
import { verifyToken } from "../crypto";
import type { Env } from "../env";
import {
  BODY_LIMITS,
  BodyTooLarge,
  apiError,
  bearerToken,
  digestEtag,
  ifNoneMatchHits,
  json,
  operatorAuth,
  readBodyText,
  rpc,
  stripInternalHeaders,
  validationResponse,
} from "./http";
import { ADMIN_PREFIX, handleAdmin } from "./admin";
import {
  handlePrincipals,
  PRINCIPALS_PREFIX,
  setVerifyFetcher,
  VERIFY_GITHUB_TOKEN_PATH,
  VERIFY_OIDC_PATH,
} from "./principals";
import { handleMcp } from "./mcp";
import { logEvent, metrics } from "./metrics";
import { roomStub, stageClaim, submitReceipts } from "./ops";
import { authLimiters, clientIp, readLimiters } from "./ratelimit";

export { metrics } from "./metrics";
export type { MetricsSnapshot } from "./metrics";
export { verifyLimiters } from "./ratelimit";
export { setVerifyFetcher, VERIFY_GITHUB_TOKEN_PATH, VERIFY_OIDC_PATH };

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, if-none-match",
  "access-control-expose-headers": "etag, x-cm-digest-version",
  "access-control-max-age": "86400",
};
const withCors = (r: Response): Response => {
  if (r.status === 101 || r.webSocket) return r;
  const h = new Headers(r.headers);
  for (const [k, v] of Object.entries(CORS)) h.set(k, v);
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
};

type RoomAction = "digest" | "proofs" | "stage" | "receipts" | "status" | "metrics" | "ws-ticket" | "ws";
const ROOM_PATH = /^\/v1\/rooms\/([^/]+)\/(digest|proofs|stage|receipts|status|metrics|ws-ticket|ws)$/;
const LOG_ENTRY_PATH = /^\/v1\/log\/(\d{1,15})$/;
const METHOD: Record<RoomAction, "GET" | "POST"> = {
  digest: "GET",
  proofs: "GET",
  stage: "POST",
  receipts: "POST",
  status: "GET",
  metrics: "GET",
  "ws-ticket": "POST",
  ws: "GET",
};

/** Decode the percent-encoded :roomId segment; null unless it is a canonical room id. */
export function decodeRoomSegment(seg: string): string | null {
  try {
    const id = decodeURIComponent(seg);
    return parseRoomId(id).ok ? id : null;
  } catch {
    return null;
  }
}

async function readJson(request: Request, max: number): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  let raw: string;
  try {
    raw = await readBodyText(request, max);
  } catch (e) {
    if (e instanceof BodyTooLarge) return { ok: false, res: apiError("payload_too_large", 413) };
    throw e;
  }
  const j = parseJson(raw, max);
  if (!j.ok) {
    metrics.inc("bad_requests");
    return { ok: false, res: validationResponse(j) };
  }
  return { ok: true, value: j.value };
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: "not_found" }), {
    status: 405,
    headers: { "content-type": "application/json", allow },
  });
}

async function handleDigest(request: Request, env: Env, ctx: ExecutionContext, url: URL, roomId: string): Promise<Response> {
  const vParam = url.searchParams.get("v");
  let version: number | undefined;
  if (vParam !== null) {
    if (!/^\d{1,15}$/.test(vParam)) return apiError("bad_format", 400, "v");
    version = Number(vParam);
  }
  metrics.inc("digest_requests");
  // Cache first: a hit never touches the Room DO.
  const r = await getDigestCached(env, roomId, version, () => roomStub(env, roomId).digest(), (p) => ctx.waitUntil(p));
  metrics.inc(r.hit ? "digest_cache_hit" : "digest_cache_miss");
  const etag = digestEtag(r.digest_version);
  const headers: Record<string, string> = {
    // Never `immutable`: a versioned URL is cached for a bounded time and must revalidate (ETag) after that.
    "cache-control": version !== undefined ? "public, max-age=60, must-revalidate" : "public, max-age=15",
    etag,
    "x-cm-digest-version": String(r.digest_version),
    "x-cm-cache": r.hit ? "hit" : "miss",
  };
  if (ifNoneMatchHits(request.headers.get("if-none-match"), etag)) {
    metrics.inc("digest_not_modified");
    return new Response(null, { status: 304, headers });
  }
  return new Response(r.body, { headers: { "content-type": "application/json", ...headers } });
}

async function handleRoomProofs(env: Env, ctx: ExecutionContext, roomId: string): Promise<Response> {
  metrics.inc("log_reads");
  const r = await getDigestCached(env, roomId, undefined, () => roomStub(env, roomId).digest(), (p) => ctx.waitUntil(p));
  const d = JSON.parse(r.body) as Digest;
  const activeIds = d.claims.filter((c) => c.state === "active").map((c) => c.claim_id);
  const log = env.LOG.get(env.LOG.idFromName(logShardName(logShardFor(roomId))));
  try {
    let head = await rpc(() => log.head());
    let proofs: Record<string, InclusionProof> = activeIds.length > 0 ? await rpc(() => log.proofs(activeIds)) : {};
    // Ensure proofs and head are from the same tree_size if a concurrent append landed between the two RPCs.
    const sample = Object.values(proofs)[0];
    if (sample && sample.tree_size !== head.tree_size) {
      head = await rpc(() => log.head());
      if (sample.tree_size !== head.tree_size) proofs = await rpc(() => log.proofs(activeIds));
    }
    const body: RoomProofsResponse = { digest_version: d.digest_version, head, proofs };
    return json(body, 200, { "cache-control": "public, max-age=15" });
  } catch (e) {
    if (isLogKeyError(e)) return apiError("unavailable", 503);
    throw e;
  }
}

async function handleStatus(env: Env, ctx: ExecutionContext, roomId: string): Promise<Response> {
  metrics.inc("status_requests");
  const { status, hit } = await getStatusCached(env, roomId, () => rpc(() => roomStub(env, roomId).status()), (p) => ctx.waitUntil(p));
  return json(status, 200, { "cache-control": "public, max-age=15", "x-cm-cache": hit ? "hit" : "miss" });
}

async function handleRoomMetrics(env: Env, roomId: string): Promise<Response> {
  const m = await rpc(() => roomStub(env, roomId).metrics());
  return json(m, 200, { "cache-control": "public, max-age=5" });
}

async function handleWsTicket(request: Request, env: Env, roomId: string): Promise<Response> {
  const token = bearerToken(request);
  if (!token) {
    metrics.inc("auth_failures");
    return apiError("unauthorized", 401);
  }
  const ip = clientIp(request, env);
  const authWait = authLimiters.ip.take(ip);
  if (authWait > 0) {
    metrics.inc("quota_exceeded");
    return json({ error: "quota_exceeded" }, 429, { "retry-after": String(Math.max(1, authWait)) });
  }
  const vt = await rpc(() => verifyToken(env, token));
  if (!vt) {
    metrics.inc("auth_failures");
    return apiError("unauthorized", 401);
  }
  authLimiters.ip.refund(ip);
  // Body is optional and ignored beyond a size bound (the client kind comes from the token's harness).
  try {
    await readBodyText(request, BODY_LIMITS.wsTicket);
  } catch (e) {
    if (e instanceof BodyTooLarge) return apiError("payload_too_large", 413);
    throw e;
  }
  const t = await roomStub(env, roomId).issueWsTicket(vt.agent, vt.agentKey, { iat: vt.payload.iat, exp: vt.payload.exp });
  metrics.inc("ws_tickets");
  logEvent({ event: "ws_ticket", outcome: "issued", roomId, principal: vt.agent.org });
  return json(t);
}

async function handleWs(request: Request, env: Env, url: URL, roomId: string): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 426,
      headers: { "content-type": "application/json", upgrade: "websocket" },
    });
  // Long-lived tokens are never accepted in the URL: use the bearer header or a single-use ticket.
  if (url.searchParams.has("token")) return apiError("bad_format", 400, "token");
  // L8: the connection kind is derived from the AUTHENTICATED token's harness (clientKindFor), never taken from the
  // client. `?kind=` is still validated, but it can only lower the kind to "dashboard".
  const requested = url.searchParams.get("kind");
  if (requested !== null && !CLIENT_KINDS.includes(requested as ClientKind)) return apiError("bad_format", 400, "kind");

  const headers = stripInternalHeaders(request.headers);
  headers.delete("authorization");
  headers.set(INTERNAL_HEADERS.room, roomId);

  const ticket = url.searchParams.get("ticket");
  const token = bearerToken(request);
  let principal = "ticket";
  let kind: ClientKind | "ticket";
  if (ticket !== null) {
    // The room that issued the ticket consumes it (single use, expiry, org binding) and derives the kind from the
    // harness the ticket was issued for. The gateway forwards only a requested downgrade.
    if (!WS_TICKET_RE.test(ticket)) {
      metrics.inc("auth_failures");
      return apiError("unauthorized", 401);
    }
    headers.set(INTERNAL_HEADERS.wsTicket, ticket);
    if (requested === "dashboard") headers.set(INTERNAL_HEADERS.client, "dashboard");
    kind = "ticket";
  } else if (token) {
    const ip = clientIp(request, env);
    const authWait = authLimiters.ip.take(ip);
    if (authWait > 0) {
      metrics.inc("quota_exceeded");
      return json({ error: "quota_exceeded" }, 429, { "retry-after": String(Math.max(1, authWait)) });
    }
    const vt = await rpc(() => verifyToken(env, token));
    if (!vt) {
      metrics.inc("auth_failures");
      return apiError("unauthorized", 401);
    }
    authLimiters.ip.refund(ip);
    kind = clientKindFor(vt.agent.harness, requested);
    headers.set(INTERNAL_HEADERS.client, kind);
    headers.set(INTERNAL_HEADERS.verifiedOrg, vt.agent.org);
    headers.set(INTERNAL_HEADERS.verifiedHarness, vt.agent.harness);
    headers.set(INTERNAL_HEADERS.verifiedVendor, vt.agent.vendor);
    headers.set(INTERNAL_HEADERS.verifiedAgentKey, vt.agentKey);
    headers.set(INTERNAL_HEADERS.verifiedIat, String(vt.payload.iat));
    headers.set(INTERNAL_HEADERS.verifiedExp, String(vt.payload.exp));
    principal = vt.agent.org;
  } else {
    metrics.inc("auth_failures");
    return apiError("unauthorized", 401);
  }
  const fwd = new URL(request.url);
  fwd.search = "";
  metrics.noteSocket(roomId + "|" + principal + "|" + kind);
  logEvent({ event: "ws", outcome: "upgrade", roomId, principal, kind });
  const res = await roomStub(env, roomId).fetch(new Request(fwd, { method: "GET", headers }));
  if (res.status === 401) metrics.inc("auth_failures");
  return res;
}

async function handleLog(env: Env, url: URL, path: string): Promise<Response> {
  metrics.inc("log_reads");
  const log = env.LOG.get(env.LOG.idFromName(logShardName(logShardFor(""))));
  // Signed heads and consistency proofs (log/http.ts): 503 rather than 500 when LOG_SIGNING_KEY is missing.
  if (path === ROUTES.logHead) return handleLogHead(env);
  if (path === ROUTES.logConsistency) return handleLogConsistency(env, url);
  if (path === ROUTES.logProof) {
    const claim = url.searchParams.get("claim");
    if (!claim || !CLAIM_ID_RE.test(claim)) return apiError("bad_format", 400, "claim");
    const proof = await rpc(() => log.findProof(claim));
    if (!proof) return apiError("not_found", 404);
    return json(proof, 200, { "cache-control": "public, max-age=60" });
  }
  const index = Number(LOG_ENTRY_PATH.exec(path)![1]);
  const entry = await rpc(() => log.entry(index));
  if (!entry) return apiError("not_found", 404);
  // The log is append-only: an entry never changes.
  return json(entry, 200, { "cache-control": "public, max-age=31536000, immutable" });
}

/** Per-IP bucket for unauthenticated reads. Returns a 429 response, or null when the read may proceed. */
function readRateLimited(request: Request, env: Env): Response | null {
  const wait = readLimiters.ip.take(clientIp(request, env));
  if (wait <= 0) return null;
  metrics.inc("quota_exceeded");
  return json({ error: "quota_exceeded" }, 429, { "retry-after": String(Math.max(1, wait)) });
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === ROUTES.healthz) return method === "GET" ? json({ ok: true }) : methodNotAllowed("GET");
  if (path === ROUTES.metrics) {
    // Operator only (M2): staging timing and traffic must not be public. 404 when METRICS_TOKEN is unset (N9: a
    // read-only token, so the dashboard never holds the write-capable ADMIN_TOKEN).
    if (method !== "GET") return methodNotAllowed("GET");
    return operatorAuth(request, env.METRICS_TOKEN) ?? json(metrics.snapshot());
  }
  if (path === ROUTES.mcp) return handleMcp(request, env, ctx);

  const room = ROOM_PATH.exec(path);
  if (room) {
    const roomId = decodeRoomSegment(room[1]!);
    const action = room[2] as RoomAction;
    const allowed = METHOD[action];
    if (method !== allowed) return methodNotAllowed(allowed);
    if (roomId === null) return apiError("bad_format", 400, "roomId");
    // M4: only the published allowlist has rooms. Decided before any DO is addressed or any state is touched.
    if (!isRoomAllowed(roomId)) return apiError("not_found", 404);
    switch (action) {
      case "digest":
        return readRateLimited(request, env) ?? handleDigest(request, env, ctx, url, roomId);
      case "proofs":
        return readRateLimited(request, env) ?? handleRoomProofs(env, ctx, roomId);
      case "status":
        return readRateLimited(request, env) ?? handleStatus(env, ctx, roomId);
      case "metrics":
        return readRateLimited(request, env) ?? handleRoomMetrics(env, roomId);
      case "ws-ticket":
        return handleWsTicket(request, env, roomId);
      case "ws":
        return handleWs(request, env, url, roomId);
      case "stage":
      case "receipts": {
        // Cheap rejection before reading a body: no/garbled bearer token.
        const token = bearerToken(request);
        if (!token) {
          metrics.inc("auth_failures");
          return apiError("unauthorized", 401);
        }
        const limit = action === "stage" ? BODY_LIMITS.stage : BODY_LIMITS.receipts;
        const body = await readJson(request, limit);
        if (!body.ok) return body.res;
        const ip = clientIp(request, env);
        const r =
          action === "stage"
            ? await stageClaim(env, token, roomId, body.value, ip)
            : await submitReceipts(env, token, roomId, body.value, ip);
        return json(r.body, r.status);
      }
    }
  }

  if (path === ROUTES.logProof || path === ROUTES.logHead || path === ROUTES.logConsistency || LOG_ENTRY_PATH.test(path))
    return method === "GET" ? (readRateLimited(request, env) ?? handleLog(env, url, path)) : methodNotAllowed("GET");
  if (path.startsWith(PRINCIPALS_PREFIX)) return handlePrincipals(request, env, path); // F1: gateway/principals.ts
  if (path.startsWith(ADMIN_PREFIX)) return handleAdmin(request, env, path);
  // Self-hosted dream worker -> RoomsService over HTTP (404 unless ROOMS_RPC_TOKEN is set; see adapters/rooms-http.ts).
  if (path.startsWith(ROOMS_RPC_PREFIX)) return handleRoomsRpc(request, env, ctx, path);
  return apiError("not_found", 404);
}

export async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  metrics.inc("requests");
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    return withCors(await route(request, env, ctx));
  } catch (e) {
    metrics.inc("internal_errors");
    logEvent({ event: "request", outcome: "error", path: new URL(request.url).pathname, error: e instanceof Error ? e.name : "unknown" });
    return withCors(apiError("internal", 500));
  }
}

export default {
  fetch: handleRequest,
} satisfies ExportedHandler<Env>;
