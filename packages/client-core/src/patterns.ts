/**
 * Shared detection helpers for error normalisation, redaction and secret scanning.
 * Pure string functions, no platform APIs. None of the exported regexes carry the g flag
 * (so `.test` is safe); use `new RegExp(src, "g")` copies via `g()` for global replacement.
 */

export function g(re: RegExp): RegExp {
  return new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
}

export const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/;

export const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
export const JWT_RE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/;
export const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
export const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
/** IPv6 (also "::1", "fe80::1%eth0"). Run AFTER timestamps are removed. */
export const IPV6_RE =
  /(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])|(?<![\w:])(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?(?:%\w+)?(?![\w:])/i;

/** Timestamps: ISO 8601, dates, clock times, month-name dates. */
export const TIMESTAMP_RES: readonly RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:\s?(?:Z|UTC|GMT|[+-]\d{2}:?\d{2}))?/i,
  /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+\d{1,2}\s+[A-Z][a-z]{2,8}\s+\d{4}(?:\s+\d{2}:\d{2}(?::\d{2})?(?:\s?(?:GMT|UTC|Z|[+-]\d{4}))?)?/,
  /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}(?:\s+[A-Z]{2,5})?(?:\s+\d{4})?/,
  /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/,
  /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/,
  /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b/i,
  /\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?(?:,?\s+\d{4})?\b/i,
  /\b\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:\s?[ap]m)?\b/i,
];

/** Top-level domains that mark a dotted token as a hostname (kept narrow so code symbols and file names survive). */
export const TLDS: ReadonlySet<string> = new Set(
  (
    "com net org io dev app ai co cloud internal local lan localdomain corp home intranet edu gov info biz me us uk de eu fr jp cn ru " +
    "xyz tech online site store ly gg tv run example invalid ca au nl se no fi es it br mx ch at be pl cz za nz kr tw hk sg id vn ir " +
    "pro page link live space top club shop blog works systems services network email host website digital team studio software"
  ).split(" "),
);

/** True if `s` (no port, no scheme) is an IPv4 address or a dotted hostname with a recognised TLD. */
export function isHostname(s: string): boolean {
  const h = s.toLowerCase().replace(/\.$/, "");
  if (h === "localhost") return true;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h)) return true;
  const labels = h.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l))) return false;
  return TLDS.has(labels[labels.length - 1]!);
}

/** Known credential prefixes (anchored via \b where sensible). */
export const SECRET_PATTERNS: readonly { kind: string; re: RegExp }[] = [
  { kind: "private_key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: "aws_access_key", re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/ },
  { kind: "aws_secret", re: /aws_?secret_?access_?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{20,}/i },
  { kind: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { kind: "gitlab_token", re: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
  { kind: "jwt", re: JWT_RE },
  { kind: "sk_api_key", re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { kind: "stripe_key", re: /\b(?:[rsp]k|whsec)_(?:live|test)?_?[A-Za-z0-9]{16,}/ },
  { kind: "slack_token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "npm_token", re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { kind: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
  { kind: "basic_auth_url", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i },
  {
    kind: "credential_assignment",
    re: /\b(?:password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|authorization|private[_-]?key)["']?\s*[:=]\s*["']?(?!<)[^\s"',;&]{6,}/i,
  },
];

export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Opaque identifier or secret-looking token: uuid, long hex, ulid, jwt, known prefixes, long mixed
 * letter/digit runs, padded base64. Error codes such as ERR_HTTP2_INVALID_STREAM or ECONNREFUSED are NOT opaque.
 */
export function isOpaqueToken(t: string): boolean {
  if (t.length < 8) return false;
  if (UUID_RE.test(t) && new RegExp("^" + UUID_RE.source + "$", "i").test(t)) return true;
  if (/^[0-9a-f]+$/i.test(t) && (t.length >= 12 || (/\d/.test(t) && /[a-f]/i.test(t) && t.length >= 8))) return true;
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(t) && /\d/.test(t)) return true;
  if (new RegExp("^" + JWT_RE.source).test(t)) return true;
  if (SECRET_PATTERNS.some((p) => p.kind !== "credential_assignment" && p.kind !== "bearer" && new RegExp("^" + p.re.source).test(t)))
    return true;
  if (/^(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|xox\w|npm|glpat)[-_]/.test(t) && t.length >= 16) return true;
  if (/^[A-Za-z0-9+/]{16,}={1,2}$/.test(t)) return true;
  for (const part of t.split(/[_\-.:]/)) {
    if (part.length >= 16 && /\d/.test(part) && /[A-Za-z]/.test(part)) return true;
  }
  if (t.length >= 32 && /^[A-Za-z0-9+/_=-]+$/.test(t) && shannonEntropy(t) >= 4.0 && (/\d/.test(t) || (/[a-z]/.test(t) && /[A-Z]/.test(t) && !/[_-]/.test(t) && !/^(?:[A-Z][a-z]+)+$/.test(t))))
    return true;
  return false;
}

/** File name extensions that make a path-like token a file path. */
export const FILE_EXT_RE = /\.[A-Za-z0-9]{1,6}$/;
