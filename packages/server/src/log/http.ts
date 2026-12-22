/**
 * Transparency-log HTTP handlers (lane F3). The gateway router (gateway/index.ts) dispatches to these:
 *
 *   GET /v1/log/head                    signed tree head {tree_size, root, at, log_key, sig}
 *   GET /v1/log/consistency?from=&to=   RFC 6962 consistency proof between two tree sizes
 *
 * Both answer 503 {error:"unavailable"} when LOG_SIGNING_KEY is missing (the log fails closed: no unsigned heads).
 */

import { logShardFor, logShardName } from "@cm/shared";
import type { Env } from "../env";
import { apiError, json } from "../gateway/http";

const SIZE_RE = /^\d{1,15}$/;

const logStub = (env: Env) => env.LOG.get(env.LOG.idFromName(logShardName(logShardFor(""))));

/** True for the fail-closed key error, which crosses the DO RPC boundary as a plain Error message. */
export function isLogKeyError(e: unknown): boolean {
  return e instanceof Error && /LOG_SIGNING_KEY/.test(e.message);
}

async function guarded(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (isLogKeyError(e)) return apiError("unavailable", 503);
    throw e;
  }
}

/** GET /v1/log/head. Short shared cache: a head is a fresh signature over the current tree. */
export function handleLogHead(env: Env): Promise<Response> {
  return guarded(async () => json(await logStub(env).head(), 200, { "cache-control": "public, max-age=15" }));
}

/**
 * GET /v1/log/consistency?from=M&to=N. 400 on malformed sizes, 404 when `to` is beyond the tree. A proof between two
 * fixed sizes never changes, so it is cacheable for good.
 */
export function handleLogConsistency(env: Env, url: URL): Promise<Response> {
  return guarded(async () => {
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    if (!SIZE_RE.test(from)) return apiError("bad_format", 400, "from");
    if (!SIZE_RE.test(to)) return apiError("bad_format", 400, "to");
    const m = Number(from);
    const n = Number(to);
    if (m > n) return apiError("bad_format", 400, "from");
    const proof = await logStub(env).consistency(m, n);
    if (!proof) return apiError("not_found", 404);
    return json(proof, 200, { "cache-control": "public, max-age=31536000, immutable" });
  });
}
