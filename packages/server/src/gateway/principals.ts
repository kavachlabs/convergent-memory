/**
 * Public principal routes (org-held keys, spec section 7). All unauthenticated: DNS / GitHub and the org's own
 * signature are the authorities, never the caller.
 *
 *   POST /v1/principals/verify                {method, domain|org, pubkey}  -> VerificationChallenge (with nonce)
 *   POST /v1/principals/verify/complete       {method, domain|org, pubkey}  -> {verified, pubkey}
 *   POST /v1/principals/revoke                {revocation, sig}             -> {revoked: true}
 *   GET  /v1/principals/{org}/reputation-history                            -> {org, entries}
 *
 * verify (start) returns the challenge for the org's own Ed25519 public key: the value commits to it
 * (orgKeyChallengeValue). Challenges are stateless (N2): the nonce is HMAC(VERIFY_CHALLENGE_SECRET, org | pubkey |
 * epoch), so a start stores nothing and can never block another key's start or completion. verify/complete names
 * the key; the server recomputes its values for the current and previous epoch, does one DNS / GitHub lookup and
 * binds the key on a match (first verification or key rotation). Both share the verify limiters (per IP, per
 * isolate, per org) and validate the org id strictly BEFORE any DO is addressed. Without VERIFY_CHALLENGE_SECRET
 * both answer 503 {error:"unavailable"}.
 *
 * revoke takes an OrgRevocation signed by the org key (cm-org revoke); the Principal DO checks the signature
 * against the bound key, the timestamp window and the nonce. Target ORG_REVOKE_ALL is the org-level revocation.
 *
 * reputation-history is the public audit trail of every reputation write (nightly and operator overrides).
 */

import {
  independenceKey,
  isPublicKey,
  ORG_ID_RE,
  orgIdFor,
  opId as newOpId,
  parseJson,
  parseOrgRevocationRequest,
  parseVerifyRequest,
  principalName,
  ROUTES,
  type Result,
} from "@cm/shared";
import type { Env } from "../env";
import {
  type Fetcher,
  normalizeGithubOrgId,
  verifyGithubOidcJwt,
  verifyGithubOrgToken,
} from "../principal/verification";
import { apiError, BODY_LIMITS, BodyTooLarge, json, readBodyText, rpc, validationResponse } from "./http";
import { logEvent, metrics } from "./metrics";
import { clientIp, readLimiters, verifyLimiters } from "./ratelimit";

export const PRINCIPALS_PREFIX = "/v1/principals/";
const VERIFY_PATH = ROUTES.verify;
const COMPLETE_PATH = ROUTES.verifyComplete;
export const VERIFY_OIDC_PATH = "/v1/principals/verify/oidc";
export const VERIFY_GITHUB_TOKEN_PATH = "/v1/principals/verify/github-token";
const REVOKE_PATH = ROUTES.revoke;
const HISTORY_PATH = /^\/v1\/principals\/([^/]{1,300})\/reputation-history$/;
/** An org revocation body: {revocation:{v,op,org,target,ts,nonce}, sig} is well under this. */
const REVOKE_BODY_LIMIT = 1024;

let customVerifyFetcher: Fetcher | null = null;

/** Inject a custom outbound Fetcher for OIDC JWKS / GitHub token verification in tests (null restores global fetch). */
export function setVerifyFetcher(fetcher: Fetcher | null): void {
  customVerifyFetcher = fetcher;
}

function activeVerifyFetcher(): Fetcher {
  return customVerifyFetcher ?? ((input, init) => fetch(input, init));
}

function authBearer(request: Request): string | null {
  const h = request.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1]?.trim() || null;
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: "not_found" }), {
    status: 405,
    headers: { "content-type": "application/json", allow },
  });
}

function rateLimited(retryAfterS: number): Response {
  metrics.inc("verify_rate_limited");
  return json({ error: "quota_exceeded" }, 429, { "retry-after": String(Math.max(1, retryAfterS)) });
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

function bad(r: Extract<Result<unknown>, { ok: false }>): Response {
  metrics.inc("bad_requests");
  return validationResponse(r);
}

/** Per-IP limit first (before the body is read), then the body, then per-isolate and per-(org, pubkey) limits (R7). */
async function verifyBody(
  request: Request,
  env: { ADAPTER?: string; TRUSTED_PROXIES?: string },
  kind: "start" | "complete",
): Promise<{ ok: true; org: string; method: "dns_txt" | "github_org"; pubkey: string } | { ok: false; res: Response }> {
  const now = Date.now();
  const ipWait = verifyLimiters.ip.take(clientIp(request, env), now);
  if (ipWait > 0) return { ok: false, res: rateLimited(ipWait) };
  const body = await readJson(request, BODY_LIMITS.verify);
  if (!body.ok) return body;
  if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value))
    return { ok: false, res: apiError("not_object", 400) };
  const { pubkey: pk, ...rest } = body.value as Record<string, unknown>;
  if (pk === undefined) return { ok: false, res: apiError("missing_field", 400, "pubkey") };
  if (!isPublicKey(pk)) return { ok: false, res: apiError("bad_format", 400, "pubkey") };
  const pubkey = pk;
  // parseVerifyRequest is closed ({method, domain} | {method, org}) and checks the org id strictly.
  const parsed = parseVerifyRequest(rest);
  if (!parsed.ok) return { ok: false, res: bad(parsed) };
  const org = orgIdFor(parsed.value);
  const globalWait = verifyLimiters.global.take("*", now);
  if (globalWait > 0) return { ok: false, res: rateLimited(globalWait) };
  // R7: key start/complete per-(org, pubkey) bucket so one attacker key cannot exhaust another key's onboarding.
  const keyWait = verifyLimiters.org.take(`${org}|${pubkey}`, now);
  if (keyWait > 0) return { ok: false, res: rateLimited(keyWait) };
  if (kind === "complete") {
    const completeWait = verifyLimiters.completeOrg.take(org, now);
    if (completeWait > 0) return { ok: false, res: rateLimited(completeWait) };
  }
  // R1: sibling subdomain orgs share one bucket per registrable domain.
  const domainWait = verifyLimiters.domain.take(independenceKey(org), now);
  if (domainWait > 0) return { ok: false, res: rateLimited(domainWait) };
  return { ok: true, org, method: parsed.value.method, pubkey };
}

const stubFor = (env: Env, org: string) => env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(org)));

/** Map the Principal DO's verification errors (they cross the RPC boundary as plain Error messages). */
function verifyError(e: unknown, op: string, org: string): Response {
  const msg = e instanceof Error ? e.message : "";
  if (msg.includes("verify_unavailable")) {
    logEvent({ event: "verify", outcome: "unavailable", opId: op, principal: org });
    return apiError("unavailable", 503);
  }
  if (msg.includes("bad_pubkey")) return apiError("bad_format", 400, "pubkey");
  if (msg.includes("method_mismatch")) return apiError("bad_format", 400, "method");
  throw e;
}

async function handleStart(request: Request, env: Env): Promise<Response> {
  const v = await verifyBody(request, env, "start");
  if (!v.ok) return v.res;
  const op = newOpId();
  try {
    const challenge = await rpc(() => stubFor(env, v.org).startVerification(v.method, v.pubkey, op));
    metrics.inc("verify_started");
    logEvent({ event: "verify", outcome: "started", opId: op, principal: v.org });
    return json(challenge);
  } catch (e) {
    return verifyError(e, op, v.org);
  }
}

async function handleComplete(request: Request, env: Env): Promise<Response> {
  const v = await verifyBody(request, env, "complete");
  if (!v.ok) return v.res;
  const op = newOpId();
  try {
    const r = await rpc(() => stubFor(env, v.org).completeVerification(v.pubkey, op));
    logEvent({ event: "verify", outcome: r.verified && r.pubkey === v.pubkey ? "verified" : "unverified", opId: op, principal: v.org });
    return json(r);
  } catch (e) {
    return verifyError(e, op, v.org);
  }
}

async function handleVerifyOidc(request: Request, env: Env): Promise<Response> {
  const now = Date.now();
  const ipWait = verifyLimiters.ip.take(clientIp(request, env), now);
  if (ipWait > 0) return rateLimited(ipWait);
  const jwt = authBearer(request);
  if (!jwt) {
    metrics.inc("auth_failures");
    return apiError("unauthorized", 401);
  }
  const body = await readJson(request, BODY_LIMITS.verify);
  if (!body.ok) return body.res;
  if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
    metrics.inc("bad_requests");
    return apiError("not_object", 400);
  }
  const o = body.value as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (k !== "pubkey") {
      metrics.inc("bad_requests");
      return apiError("unknown_field", 400, k);
    }
  }
  if (o.pubkey === undefined) {
    metrics.inc("bad_requests");
    return apiError("missing_field", 400, "pubkey");
  }
  if (!isPublicKey(o.pubkey)) {
    metrics.inc("bad_requests");
    return apiError("bad_format", 400, "pubkey");
  }
  const pubkey = o.pubkey;
  const globalWait = verifyLimiters.global.take("*", now);
  if (globalWait > 0) return rateLimited(globalWait);

  const verified = await verifyGithubOidcJwt(jwt, {
    fetcher: activeVerifyFetcher(),
    jwksUrl: env.GITHUB_OIDC_JWKS_URL,
    issuer: env.GITHUB_OIDC_ISSUER,
    audience: env.GITHUB_OIDC_AUDIENCE,
    now,
  });
  if (!verified.ok) {
    if (verified.status === 503) {
      logEvent({ event: "verify", method: "github_oidc", outcome: "unavailable" });
      return apiError("unavailable", 503);
    }
    metrics.inc("auth_failures");
    return apiError(verified.status === 403 ? "forbidden" : "unauthorized", verified.status);
  }

  const org = verified.org;
  const completeWait = verifyLimiters.completeOrg.take(org, now);
  if (completeWait > 0) return rateLimited(completeWait);
  const domainWait = verifyLimiters.domain.take(independenceKey(org), now);
  if (domainWait > 0) return rateLimited(domainWait);

  const op = newOpId();
  try {
    const r = await rpc(() => stubFor(env, org).bindVerifiedKey(pubkey, "github_oidc", op));
    const bound = r.verified && r.pubkey === pubkey;
    logEvent({ event: "verify", method: "github_oidc", outcome: bound ? "verified" : "rejected", opId: op, principal: org });
    if (!bound) return apiError("forbidden", 409, "pubkey");
    return json({ verified: true, org, pubkey, method: "github_oidc" });
  } catch (e) {
    return verifyError(e, op, org);
  }
}

async function handleVerifyGithubToken(request: Request, env: Env): Promise<Response> {
  const now = Date.now();
  const ipWait = verifyLimiters.ip.take(clientIp(request, env), now);
  if (ipWait > 0) return rateLimited(ipWait);
  const ghToken = authBearer(request);
  if (!ghToken) {
    metrics.inc("auth_failures");
    return apiError("unauthorized", 401);
  }
  const body = await readJson(request, BODY_LIMITS.verify);
  if (!body.ok) return body.res;
  if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
    metrics.inc("bad_requests");
    return apiError("not_object", 400);
  }
  const o = body.value as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (k !== "org" && k !== "pubkey") {
      metrics.inc("bad_requests");
      return apiError("unknown_field", 400, k);
    }
  }
  if (o.org === undefined) {
    metrics.inc("bad_requests");
    return apiError("missing_field", 400, "org");
  }
  const norm = normalizeGithubOrgId(o.org);
  if (!norm) {
    metrics.inc("bad_requests");
    return apiError("bad_format", 400, "org");
  }
  if (o.pubkey === undefined) {
    metrics.inc("bad_requests");
    return apiError("missing_field", 400, "pubkey");
  }
  if (!isPublicKey(o.pubkey)) {
    metrics.inc("bad_requests");
    return apiError("bad_format", 400, "pubkey");
  }
  const pubkey = o.pubkey;

  const globalWait = verifyLimiters.global.take("*", now);
  if (globalWait > 0) return rateLimited(globalWait);
  const completeWait = verifyLimiters.completeOrg.take(norm.org, now);
  if (completeWait > 0) return rateLimited(completeWait);
  const domainWait = verifyLimiters.domain.take(independenceKey(norm.org), now);
  if (domainWait > 0) return rateLimited(domainWait);

  const verified = await verifyGithubOrgToken(norm.org, ghToken, {
    fetcher: activeVerifyFetcher(),
    githubApiUrl: env.GITHUB_API_URL,
  });
  if (!verified.ok) {
    if (verified.status === 400) {
      metrics.inc("bad_requests");
      return apiError("bad_format", 400, "org");
    }
    if (verified.status === 503) {
      logEvent({ event: "verify", method: "github_token", outcome: "unavailable", principal: norm.org });
      return apiError("unavailable", 503);
    }
    metrics.inc("auth_failures");
    return apiError(verified.status === 403 ? "forbidden" : "unauthorized", verified.status);
  }

  const op = newOpId();
  try {
    const r = await rpc(() => stubFor(env, verified.org).bindVerifiedKey(pubkey, "github_token", op));
    const bound = r.verified && r.pubkey === pubkey;
    logEvent({ event: "verify", method: "github_token", outcome: bound ? "verified" : "rejected", opId: op, principal: verified.org });
    if (!bound) return apiError("forbidden", 409, "pubkey");
    return json({ verified: true, org: verified.org, pubkey, method: "github_token" });
  } catch (e) {
    return verifyError(e, op, verified.org);
  }
}

async function handleRevoke(request: Request, env: Env): Promise<Response> {
  const ipWait = verifyLimiters.ip.take(clientIp(request, env), Date.now());
  if (ipWait > 0) return rateLimited(ipWait);
  const body = await readJson(request, REVOKE_BODY_LIMIT);
  if (!body.ok) return body.res;
  const parsed = parseOrgRevocationRequest(body.value);
  if (!parsed.ok) return bad(parsed);
  const { revocation, sig } = parsed.value;
  // Retrying is safe: the identical signed request is idempotent in the DO.
  const r = await rpc(() => stubFor(env, revocation.org).applyOrgRevocation(revocation, sig));
  logEvent({ event: "org_revoke", outcome: r, principal: revocation.org });
  switch (r) {
    case "revoked":
      return json({ revoked: true });
    case "bad_request":
      return apiError("bad_format", 400, "revocation");
    case "stale":
      return apiError("out_of_range", 400, "revocation.ts");
    case "replay":
      return apiError("forbidden", 409, "revocation.nonce");
    case "unverified":
    case "bad_signature":
      metrics.inc("auth_failures");
      return apiError("unauthorized", 401);
  }
}

async function handleHistory(request: Request, env: Env, seg: string): Promise<Response> {
  let org: string;
  try {
    org = decodeURIComponent(seg);
  } catch {
    return apiError("bad_format", 400, "org");
  }
  if (!ORG_ID_RE.test(org)) return apiError("bad_format", 400, "org");
  const wait = readLimiters.ip.take(clientIp(request, env), Date.now());
  if (wait > 0) return json({ error: "quota_exceeded" }, 429, { "retry-after": String(Math.max(1, wait)) });
  const entries = await rpc(() => stubFor(env, org).reputationHistory());
  return json({ org, entries }, 200, { "cache-control": "public, max-age=60" });
}

/** Dispatch for every path under /v1/principals/. */
export async function handlePrincipals(request: Request, env: Env, path: string): Promise<Response> {
  const method = request.method;
  if (path === VERIFY_PATH) return method === "POST" ? handleStart(request, env) : methodNotAllowed("POST");
  if (path === COMPLETE_PATH) return method === "POST" ? handleComplete(request, env) : methodNotAllowed("POST");
  if (path === VERIFY_OIDC_PATH) return method === "POST" ? handleVerifyOidc(request, env) : methodNotAllowed("POST");
  if (path === VERIFY_GITHUB_TOKEN_PATH) return method === "POST" ? handleVerifyGithubToken(request, env) : methodNotAllowed("POST");
  if (path === REVOKE_PATH) return method === "POST" ? handleRevoke(request, env) : methodNotAllowed("POST");
  const h = HISTORY_PATH.exec(path);
  if (h) return method === "GET" ? handleHistory(request, env, h[1]!) : methodNotAllowed("GET");
  return apiError("not_found", 404);
}
