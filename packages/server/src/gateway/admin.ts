/**
 * Operator routes: revoke agent tokens and override reputation.
 *
 * Org-held keys: orgs complete verification on the public route (POST /v1/principals/verify/complete) and mint
 * their own agent tokens locally (`cm-org mint`), so there is no operator minting and no operator completion.
 * What remains is OPERATOR-only: these routes need the ADMIN_TOKEN secret as a bearer token and return 404 when
 * ADMIN_TOKEN is unset (the default), so a public deployment exposes nothing.
 *
 *   POST /v1/admin/principals/revoke      {org, agent_key} | {org, all: true}   -> {revoked}
 *   POST /v1/admin/principals/reputation  {org, score, cluster}                 -> {ok}
 *
 * Operation ids are always generated here (never taken from the caller), and no response or stored op result
 * carries a secret. Every reputation override is appended to the org's public audit trail
 * (GET /v1/principals/{org}/reputation-history, source "admin").
 */
import { opId as newOpId, ORG_ID_RE, principalName } from "@cm/shared";
import type { Env } from "../env";
import { apiError, json } from "./http";

export const ADMIN_PREFIX = "/v1/admin/principals/";

/** Constant-time string comparison (length leaks only). */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  const secret = env.ADMIN_TOKEN;
  if (!secret || secret.length < 32) return apiError("not_found", 404);
  if (request.method !== "POST") return apiError("not_found", 405);
  const auth = request.headers.get("authorization") ?? "";
  if (!safeEqual(auth, `Bearer ${secret}`)) return apiError("unauthorized", 401);
  const text = await request.text();
  if (text.length > 2048) return apiError("payload_too_large", 413);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return apiError("bad_format", 400, "body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError("bad_format", 400, "body");
  const org = body.org;
  if (typeof org !== "string" || !ORG_ID_RE.test(org)) return apiError("bad_format", 400, "org");
  const stub = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(org)));
  const op = newOpId();
  switch (path.slice(ADMIN_PREFIX.length)) {
    case "revoke":
      if (body.all === true) return json({ revoked: await stub.revokeAllTokens(Date.now(), op) });
      return json({ revoked: await stub.revokeAgent(String(body.agent_key), op) });
    case "reputation": {
      const score = Number(body.score);
      if (!Number.isFinite(score) || score < 0 || score > 1) return apiError("bad_format", 400, "score");
      return json({ ok: await stub.setReputation(score, String(body.cluster), op, "admin") });
    }
    default:
      return apiError("not_found", 404);
  }
}
