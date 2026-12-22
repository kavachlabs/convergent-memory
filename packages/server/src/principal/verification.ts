/**
 * Organisation verification checks (section 7, identity). Both are behind an injectable `Fetcher`
 * so tests never touch the network.
 *
 * The challenge value commits to the org's own public key (orgKeyChallengeValue in @cm/shared), under a nonce
 * derived statelessly from a server secret (challengeNonce below).
 *
 *  - dns_txt:    TXT record `_cm-verify.<domain>` must contain the challenge value. Looked up with
 *                DNS-over-HTTPS JSON (`?name=&type=TXT`, `accept: application/dns-json`) against a
 *                configurable resolver (default Cloudflare's).
 *  - github_org: the GitHub organisation's public profile `description` or `blog` must contain the
 *                challenge value (GET {api}/orgs/{org}, unauthenticated). An org owner edits the profile,
 *                which proves admin control of the org; the value can be removed after verification.
 */

import { CLOCK_SKEW_MS, canonicalJson, fromBase64Url, ORG_ID_RE, orgKeyChallengeValue, toBase64Url, utf8 } from "@cm/shared";

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_DOH_RESOLVER_URL = "https://cloudflare-dns.com/dns-query";
export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const DEFAULT_GITHUB_OIDC_JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks";
export const DEFAULT_GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const DEFAULT_GITHUB_OIDC_AUDIENCE = "blindfold";
export const DNS_CHALLENGE_PREFIX = "_cm-verify.";
/**
 * Stateless challenges (N2). The nonce is HMAC-SHA256(VERIFY_CHALLENGE_SECRET, canonicalJson({org, pubkey, epoch})) with
 * epoch = floor(now / CHALLENGE_EPOCH_MS); record_value = orgKeyChallengeValue(org, pubkey, nonce). Nothing is stored
 * at start, so there is no table to fill and no cap to hit. Completion recomputes the values for the submitted key in
 * the current and previous epoch, so a published value stays valid for between one and two epochs (36 h to 72 h).
 */
export const CHALLENGE_EPOCH_MS = 36 * 60 * 60 * 1000;
/** Longest a challenge stays valid (two epochs). */
export const CHALLENGE_TTL_MS = 2 * CHALLENGE_EPOCH_MS;
/** VERIFY_CHALLENGE_SECRET must be at least this long; shorter (or unset) = verification unavailable (fail closed). */
export const VERIFY_SECRET_MIN_LENGTH = 32;

export function challengeEpoch(now: number): number {
  return Math.floor(now / CHALLENGE_EPOCH_MS);
}

/** End (ms, exclusive) of the window in which a challenge issued in `epoch` completes. */
export function challengeExpiresAt(epoch: number): number {
  return (epoch + 2) * CHALLENGE_EPOCH_MS;
}

/** base64url HMAC-SHA256(secret, canonicalJson({org, pubkey, epoch})): 43 chars, matches CHALLENGE_NONCE_RE. */
export async function challengeNonce(secret: string, org: string, pubkey: string, epoch: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, utf8(canonicalJson({ org, pubkey, epoch })));
  return toBase64Url(new Uint8Array(mac));
}

/** The record value for `pubkey` in `epoch`, with the nonce it commits to. */
export async function challengeFor(
  secret: string,
  org: string,
  pubkey: string,
  epoch: number,
): Promise<{ nonce: string; value: string }> {
  const nonce = await challengeNonce(secret, org, pubkey, epoch);
  return { nonce, value: await orgKeyChallengeValue(org, pubkey, nonce) };
}

export interface VerifierConfig {
  fetcher: Fetcher;
  dohResolverUrl: string;
  githubApiUrl: string;
}

const TIMEOUT_MS = 5_000;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_OIDC_JWT_LENGTH = 16 * 1024;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_FAILED_REFRESH_COOLDOWN_MS = 10_000;
const B64URL_SEG_RE = /^[A-Za-z0-9_-]+$/;
const BEARER_TOKEN_CHAR_RE = /^[\x21-\x7e]{1,512}$/;

async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  const cl = res.headers.get("content-length");
  if (cl !== null) {
    const n = Number(cl);
    if (!Number.isFinite(n) || n < 0 || n > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

async function getJson(fetcher: Fetcher, url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await fetcher(url, { method: "GET", headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const text = await readBoundedText(res, MAX_JSON_BYTES);
  if (text === null) return null;
  return JSON.parse(text) as unknown;
}

/** Decode a DoH TXT `data` field: one or more quoted character-strings, concatenated. */
export function decodeTxtData(data: string): string {
  const parts = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
  return parts.length ? parts.join("") : data;
}

/** All TXT values at `name` (character-strings joined, trimmed); [] on any failure. Never throws. */
export async function dnsTxtValues(cfg: VerifierConfig, name: string): Promise<string[]> {
  try {
    const url = `${cfg.dohResolverUrl}?name=${encodeURIComponent(name)}&type=TXT`;
    const body = (await getJson(cfg.fetcher, url, { accept: "application/dns-json" })) as {
      Status?: number;
      Answer?: { type?: number; data?: string }[];
    } | null;
    if (!body || body.Status !== 0 || !Array.isArray(body.Answer)) return [];
    return body.Answer.filter((a) => a.type === 16 && typeof a.data === "string").map((a) => decodeTxtData(a.data!).trim());
  } catch {
    return [];
  }
}

/** True iff a TXT record at `name` equals `expected` (after joining character-strings). Never throws. */
export async function checkDnsTxt(cfg: VerifierConfig, name: string, expected: string): Promise<boolean> {
  return (await dnsTxtValues(cfg, name)).includes(expected);
}

/**
 * The public profile texts (description, blog) of GitHub org `org`; [] unless the org exists with a matching
 * login and type Organization. Never throws.
 */
export async function githubOrgTexts(cfg: VerifierConfig, org: string): Promise<string[]> {
  try {
    const url = `${cfg.githubApiUrl}/orgs/${encodeURIComponent(org)}`;
    const body = (await getJson(cfg.fetcher, url, {
      accept: "application/vnd.github+json",
      "user-agent": "convergent-memory-verifier",
    })) as { login?: string; type?: string; description?: string | null; blog?: string | null } | null;
    if (!body || typeof body.login !== "string" || body.login.toLowerCase() !== org.toLowerCase()) return [];
    if (body.type !== undefined && body.type !== "Organization") return [];
    return [body.description, body.blog].filter((s): s is string => typeof s === "string");
  } catch {
    return [];
  }
}

/** True iff GitHub org `org` exists with a matching login and its description or blog contains `expected`. */
export async function checkGithubOrg(cfg: VerifierConfig, org: string, expected: string): Promise<boolean> {
  return (await githubOrgTexts(cfg, org)).some((s) => s.includes(expected));
}

// ---------------------------------------------------------------------------------------------
// Zero-DNS-TXT org attestation: GitHub Actions OIDC JWT & GitHub Token membership verification
// ---------------------------------------------------------------------------------------------

export type SupportedOidcAlg = "RS256" | "PS256";

interface RsaJwkEntry {
  kid?: string;
  alg?: string;
  use?: string;
  n: string;
  e: string;
}

interface CachedJwks {
  keys: RsaJwkEntry[];
  fetchedAt: number;
  lastFailedRefreshAt: number;
}

const jwksCacheByFetcher = new WeakMap<Fetcher, Map<string, CachedJwks>>();

function cacheMapFor(fetcher: Fetcher): Map<string, CachedJwks> {
  let m = jwksCacheByFetcher.get(fetcher);
  if (!m) {
    m = new Map();
    jwksCacheByFetcher.set(fetcher, m);
  }
  return m;
}

function parseJwksBody(raw: unknown): RsaJwkEntry[] | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const keys = (raw as { keys?: unknown }).keys;
  if (!Array.isArray(keys) || keys.length > 64) return null;
  const out: RsaJwkEntry[] = [];
  for (const k of keys) {
    if (typeof k !== "object" || k === null || Array.isArray(k)) continue;
    const o = k as Record<string, unknown>;
    if (o.kty !== "RSA") continue;
    if (o.use !== undefined && o.use !== "sig") continue;
    if (typeof o.n !== "string" || o.n.length === 0 || o.n.length > 4096 || !B64URL_SEG_RE.test(o.n)) continue;
    if (typeof o.e !== "string" || o.e.length === 0 || o.e.length > 64 || !B64URL_SEG_RE.test(o.e)) continue;
    const entry: RsaJwkEntry = { n: o.n, e: o.e };
    if (typeof o.kid === "string" && o.kid.length > 0 && o.kid.length <= 256) entry.kid = o.kid;
    if (typeof o.alg === "string" && o.alg.length > 0 && o.alg.length <= 32) entry.alg = o.alg;
    if (typeof o.use === "string") entry.use = o.use;
    out.push(entry);
  }
  return out;
}

async function fetchJwks(fetcher: Fetcher, jwksUrl: string): Promise<RsaJwkEntry[] | null> {
  try {
    const raw = await getJson(fetcher, jwksUrl, {
      accept: "application/json",
      "user-agent": "blindfold-verifier",
    });
    return raw === null ? null : parseJwksBody(raw);
  } catch {
    return null;
  }
}

function matchingJwks(keys: readonly RsaJwkEntry[], alg: SupportedOidcAlg, kid: string | undefined): RsaJwkEntry[] {
  const byAlg = keys.filter((k) => k.alg === undefined || k.alg === alg);
  if (kid !== undefined) return byAlg.filter((k) => k.kid === kid);
  return byAlg.length === 1 ? byAlg : [];
}

async function resolveOidcJwks(
  fetcher: Fetcher,
  jwksUrl: string,
  alg: SupportedOidcAlg,
  kid: string | undefined,
  now: number,
): Promise<{ ok: true; keys: RsaJwkEntry[] } | { ok: false; unavailable: boolean }> {
  const map = cacheMapFor(fetcher);
  let cached = map.get(jwksUrl);
  if (!cached || now - cached.fetchedAt >= JWKS_CACHE_TTL_MS) {
    const fresh = await fetchJwks(fetcher, jwksUrl);
    if (!fresh) return { ok: false, unavailable: true };
    cached = { keys: fresh, fetchedAt: now, lastFailedRefreshAt: 0 };
    map.set(jwksUrl, cached);
  }
  let matches = matchingJwks(cached.keys, alg, kid);
  // Key rotation by kid: if the requested kid is not in the cached JWKS, refresh immediately (throttling only repeated misses).
  if (matches.length === 0 && kid !== undefined && now - cached.fetchedAt > 0 && now - cached.lastFailedRefreshAt >= JWKS_FAILED_REFRESH_COOLDOWN_MS) {
    const refreshed = await fetchJwks(fetcher, jwksUrl);
    if (!refreshed) return { ok: false, unavailable: true };
    matches = matchingJwks(refreshed, alg, kid);
    cached = {
      keys: refreshed,
      fetchedAt: now,
      lastFailedRefreshAt: matches.length === 0 ? now : 0,
    };
    map.set(jwksUrl, cached);
  } else if (matches.length === 0 && kid !== undefined && now === cached.fetchedAt && cached.lastFailedRefreshAt === 0) {
    // Wait: if two calls happen inside the exact same millisecond in tests and kid rotated, allow refresh when kid wasn't just missed.
    const refreshed = await fetchJwks(fetcher, jwksUrl);
    if (refreshed) {
      matches = matchingJwks(refreshed, alg, kid);
      cached = {
        keys: refreshed,
        fetchedAt: now,
        lastFailedRefreshAt: matches.length === 0 ? now : 0,
      };
      map.set(jwksUrl, cached);
    }
  }
  return { ok: true, keys: matches };
}

async function verifyRsaSignature(
  jwk: RsaJwkEntry,
  alg: SupportedOidcAlg,
  signingInput: Uint8Array,
  sigBytes: Uint8Array,
): Promise<boolean> {
  try {
    const importAlg =
      alg === "RS256"
        ? ({ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const)
        : ({ name: "RSA-PSS", hash: "SHA-256" } as const);
    const verifyAlg =
      alg === "RS256"
        ? ({ name: "RSASSA-PKCS1-v1_5" } as const)
        : ({ name: "RSA-PSS", saltLength: 32 } as const);
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg, ext: true },
      importAlg,
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      verifyAlg,
      key,
      sigBytes as Uint8Array<ArrayBuffer>,
      signingInput as Uint8Array<ArrayBuffer>,
    );
  } catch {
    return false;
  }
}

export interface GithubOidcVerifyOptions {
  fetcher: Fetcher;
  jwksUrl?: string;
  issuer?: string;
  audience?: string;
  now?: number;
}

export type GithubOidcFailureReason =
  | "malformed_jwt"
  | "unsupported_alg"
  | "jwks_unavailable"
  | "bad_signature"
  | "wrong_iss"
  | "wrong_aud"
  | "expired"
  | "not_yet_valid"
  | "bad_iat"
  | "bad_repository_owner";

export type GithubOidcVerifyResult =
  | { ok: true; org: string; owner: string }
  | { ok: false; status: 401 | 403 | 503; reason: GithubOidcFailureReason };

/**
 * Verify a GitHub Actions OIDC JWT against JWKS using WebCrypto (`RS256` / `PS256`) and extract canonical `gh:<owner>`.
 * Never logs or echoes the JWT.
 */
export async function verifyGithubOidcJwt(jwt: string, opts: GithubOidcVerifyOptions): Promise<GithubOidcVerifyResult> {
  if (typeof jwt !== "string" || jwt.length < 16 || jwt.length > MAX_OIDC_JWT_LENGTH)
    return { ok: false, status: 401, reason: "malformed_jwt" };
  const parts = jwt.split(".");
  if (parts.length !== 3) return { ok: false, status: 401, reason: "malformed_jwt" };
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  if (!headerB64 || !payloadB64 || !sigB64 || !B64URL_SEG_RE.test(headerB64) || !B64URL_SEG_RE.test(payloadB64) || !B64URL_SEG_RE.test(sigB64))
    return { ok: false, status: 401, reason: "malformed_jwt" };

  let headerObj: unknown;
  let payloadObj: unknown;
  let sigBytes: Uint8Array;
  try {
    const td = new TextDecoder();
    headerObj = JSON.parse(td.decode(fromBase64Url(headerB64)));
    payloadObj = JSON.parse(td.decode(fromBase64Url(payloadB64)));
    sigBytes = fromBase64Url(sigB64);
  } catch {
    return { ok: false, status: 401, reason: "malformed_jwt" };
  }
  if (typeof headerObj !== "object" || headerObj === null || Array.isArray(headerObj))
    return { ok: false, status: 401, reason: "malformed_jwt" };
  if (typeof payloadObj !== "object" || payloadObj === null || Array.isArray(payloadObj))
    return { ok: false, status: 401, reason: "malformed_jwt" };

  const header = headerObj as Record<string, unknown>;
  if (header.alg !== "RS256" && header.alg !== "PS256")
    return { ok: false, status: 401, reason: "unsupported_alg" };
  if (header.typ !== undefined && (typeof header.typ !== "string" || header.typ.toUpperCase() !== "JWT"))
    return { ok: false, status: 401, reason: "malformed_jwt" };
  let kid: string | undefined;
  if (header.kid !== undefined) {
    if (typeof header.kid !== "string" || header.kid.length === 0 || header.kid.length > 256)
      return { ok: false, status: 401, reason: "malformed_jwt" };
    kid = header.kid;
  }

  const now = opts.now ?? Date.now();
  const jwksUrl = opts.jwksUrl || DEFAULT_GITHUB_OIDC_JWKS_URL;
  const resolved = await resolveOidcJwks(opts.fetcher, jwksUrl, header.alg, kid, now);
  if (!resolved.ok) return { ok: false, status: 503, reason: "jwks_unavailable" };
  if (resolved.keys.length === 0) return { ok: false, status: 401, reason: "bad_signature" };

  const signingInput = utf8(`${headerB64}.${payloadB64}`);
  let sigOk = false;
  for (const key of resolved.keys) {
    if (await verifyRsaSignature(key, header.alg, signingInput, sigBytes)) {
      sigOk = true;
      break;
    }
  }
  if (!sigOk) return { ok: false, status: 401, reason: "bad_signature" };

  const payload = payloadObj as Record<string, unknown>;
  const expectedIssuer = opts.issuer || DEFAULT_GITHUB_OIDC_ISSUER;
  const expectedAudience = opts.audience || DEFAULT_GITHUB_OIDC_AUDIENCE;

  if (typeof payload.iss !== "string" || payload.iss !== expectedIssuer)
    return { ok: false, status: 401, reason: "wrong_iss" };

  const audMatch =
    payload.aud === expectedAudience ||
    (Array.isArray(payload.aud) &&
      payload.aud.length > 0 &&
      payload.aud.length <= 16 &&
      payload.aud.every((a) => typeof a === "string") &&
      payload.aud.includes(expectedAudience));
  if (!audMatch) return { ok: false, status: 401, reason: "wrong_aud" };

  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp))
    return { ok: false, status: 401, reason: "expired" };
  if (now >= payload.exp * 1000 + CLOCK_SKEW_MS)
    return { ok: false, status: 401, reason: "expired" };

  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf))
      return { ok: false, status: 401, reason: "not_yet_valid" };
    if (now < payload.nbf * 1000 - CLOCK_SKEW_MS)
      return { ok: false, status: 401, reason: "not_yet_valid" };
  }

  if (payload.iat !== undefined) {
    if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat))
      return { ok: false, status: 401, reason: "bad_iat" };
    if (now < payload.iat * 1000 - CLOCK_SKEW_MS || payload.exp < payload.iat)
      return { ok: false, status: 401, reason: "bad_iat" };
  }

  let owner: string | null = null;
  if (typeof payload.repository_owner === "string" && payload.repository_owner.length > 0) {
    owner = payload.repository_owner.toLowerCase();
    if (typeof payload.repository === "string") {
      const slash = payload.repository.indexOf("/");
      if (slash <= 0 || payload.repository.slice(0, slash).toLowerCase() !== owner)
        return { ok: false, status: 403, reason: "bad_repository_owner" };
    }
  } else if (typeof payload.repository === "string") {
    const slash = payload.repository.indexOf("/");
    if (slash > 0 && slash < payload.repository.length - 1 && payload.repository.indexOf("/", slash + 1) === -1) {
      owner = payload.repository.slice(0, slash).toLowerCase();
    }
  }
  if (!owner) return { ok: false, status: 403, reason: "bad_repository_owner" };
  const org = `gh:${owner}`;
  if (!ORG_ID_RE.test(org)) return { ok: false, status: 403, reason: "bad_repository_owner" };
  return { ok: true, org, owner };
}

/** Normalize `"acme"` or `"gh:acme"` (case-insensitive) to `{ org: "gh:acme", login: "acme" }`, or null if invalid. */
export function normalizeGithubOrgId(rawOrg: unknown): { org: string; login: string } | null {
  if (typeof rawOrg !== "string" || rawOrg.length === 0 || rawOrg.length > 64) return null;
  const lower = rawOrg.toLowerCase();
  const login = lower.startsWith("gh:") ? lower.slice(3) : lower;
  const org = `gh:${login}`;
  return ORG_ID_RE.test(org) ? { org, login } : null;
}

export interface GithubTokenVerifyOptions {
  fetcher: Fetcher;
  githubApiUrl?: string;
}

export type GithubTokenVerifyResult =
  | { ok: true; org: string; login: string; role: "admin" | "member" }
  | { ok: false; status: 400 | 401 | 403 | 503; reason: "bad_org" | "unauthorized" | "forbidden" | "github_unavailable" };

/**
 * Verify active GitHub org membership (`admin` or `member`) via `GET /user/memberships/orgs/{org}`.
 * The GitHub token is NEVER logged, persisted, or forwarded anywhere except `githubApiUrl`.
 */
export async function verifyGithubOrgToken(
  rawOrg: unknown,
  githubToken: string,
  opts: GithubTokenVerifyOptions,
): Promise<GithubTokenVerifyResult> {
  const normalized = normalizeGithubOrgId(rawOrg);
  if (!normalized) return { ok: false, status: 400, reason: "bad_org" };
  if (typeof githubToken !== "string" || !BEARER_TOKEN_CHAR_RE.test(githubToken))
    return { ok: false, status: 401, reason: "unauthorized" };

  const base = (opts.githubApiUrl || DEFAULT_GITHUB_API_URL).replace(/\/+$/, "");
  const url = `${base}/user/memberships/orgs/${encodeURIComponent(normalized.login)}`;
  let res: Response;
  try {
    res = await opts.fetcher(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "blindfold-verifier",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 503, reason: "github_unavailable" };
  }

  if (res.status === 401) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: 401, reason: "unauthorized" };
  }
  if (res.status === 403 || res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: 403, reason: "forbidden" };
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: 503, reason: "github_unavailable" };
  }

  let body: unknown;
  try {
    const text = await readBoundedText(res, MAX_JSON_BYTES);
    if (text === null) return { ok: false, status: 503, reason: "github_unavailable" };
    body = JSON.parse(text);
  } catch {
    return { ok: false, status: 503, reason: "github_unavailable" };
  }

  if (typeof body !== "object" || body === null || Array.isArray(body))
    return { ok: false, status: 503, reason: "github_unavailable" };
  const b = body as {
    state?: unknown;
    role?: unknown;
    organization?: { login?: unknown } | null;
  };
  const orgLogin = typeof b.organization?.login === "string" ? b.organization.login.toLowerCase() : "";
  if (b.state !== "active" || orgLogin !== normalized.login || (b.role !== "admin" && b.role !== "member")) {
    return { ok: false, status: 403, reason: "forbidden" };
  }
  return { ok: true, org: normalized.org, login: normalized.login, role: b.role };
}
