/**
 * Error-signature normalisation (spec section 4).
 *
 * Keep: error class / code, HTTP status, failing symbol (function, endpoint, flag, module).
 * Drop: paths, line numbers, user names, hostnames, ids (uuid/hex/ulid), timestamps, tokens, numbers.
 * Then lower-case and collapse whitespace. error_sig = sha256Hex(error_norm).
 *
 * Deterministic and pure: two machines with the same failure but different paths, hosts, users or ids
 * produce the same error_norm. The output satisfies ERROR_NORM_RE and the "already normalised" check
 * in parseClaim (no upper-case, backticks or backslashes).
 */

import { ERROR_NORM_RE, MAX_ERROR_NORM_LENGTH, sha256Hex } from "@cm/shared";
import {
  ANSI_RE,
  EMAIL_RE,
  FILE_EXT_RE,
  IPV6_RE,
  TIMESTAMP_RES,
  g,
  isHostname,
  isOpaqueToken,
} from "./patterns";

export interface StructuredError {
  /** HTTP status (or mapped CLI exit status). */
  status?: number;
  /** Error class or code, e.g. "ECONNREFUSED", "ValueError", "missing_header". */
  code?: string;
  /** Failing symbol: endpoint ("POST /v2/charge"), function, flag. */
  symbol?: string;
  message?: string;
  stack?: string;
}

export type ErrorInput = string | StructuredError;

export interface NormalizedError {
  error_norm: string;
  error_sig: string;
}

export interface NormalizeOptions {
  /** Extra literal strings (this machine's user name, hostname, ...) removed before normalising. */
  drop?: readonly string[];
}

const METHODS = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS";
const FS_ROOTS =
  /^\/(?:Users|home|tmp|var|usr|opt|etc|app|workspace|workspaces|srv|root|mnt|Volumes|private|proc|sys|dev|bin|lib|run|builds?|github|__w|runner|nix|snap|code|project|src|work)(?:\/|$)/;

const STATUS_PHRASES =
  "bad request|unauthorized|payment required|forbidden|not found|method not allowed|not acceptable|request timeout|conflict|gone|precondition failed|payload too large|unsupported media type|unprocessable entity|unprocessable content|too many requests|internal server error|not implemented|bad gateway|service unavailable|gateway timeout";

/** Extract the textual head of an error: drop stack frames and traceback scaffolding. */
export function dropStackFrames(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const isPython = lines.some((l) => /^Traceback \(most recent call last\)/.test(l));
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() === "") continue;
    if (/^\s*at\s+\S/.test(l)) continue; // js / java / dotnet frames
    if (/^\s*File\s+".*",\s+line\s+\d+/.test(l)) {
      const next = lines[i + 1];
      if (next !== undefined && /^\s{3,}\S/.test(next) && !/^\s*File\s+"/.test(next)) i++; // source line
      continue;
    }
    if (/^Traceback \(most recent call last\)/.test(l)) continue;
    if (/^\s*[\^~]+\s*$/.test(l)) continue;
    if (/^\s*\.{3}\s*\d*\s*(more|frames?)/i.test(l)) continue;
    if (/^(?:During handling of the above exception|The above exception was)/.test(l)) continue;
    if (/^\s+\d+:\s/.test(l) || /^\s*-->\s/.test(l)) continue; // rust backtrace / location
    if (/^\s*goroutine \d+/.test(l) || /^\s+\S+\.go:\d+/.test(l) || /^\s*\S+\(0x[0-9a-f]+/.test(l)) continue; // go
    if (/^\s+\/\S+:\d+/.test(l)) continue;
    if (/^\s*(?:stack backtrace|note: run with `RUST_BACKTRACE)/i.test(l)) continue;
    kept.push(l.trim());
  }
  if (kept.length === 0) return "";
  if (isPython) return kept[kept.length - 1]!;
  return kept.slice(0, 2).join(" ");
}

/**
 * Words that introduce a tenant / person / account identifier. The value after them is dropped (the word stays).
 * Documented, deliberately conservative: only words whose next token is almost always a name or id.
 */
export const TENANT_KEYWORDS = [
  "org",
  "organization",
  "organisation",
  "tenant",
  "workspace",
  "customer",
  "patient",
  "company",
  "merchant",
  "employee",
] as const;
const TENANT_STOP =
  "not|is|was|has|have|does|doesn|did|do|can|cannot|could|must|should|will|already|exists?|found|missing|required|invalid|unknown|with|without|in|on|at|to|from|and|or|but|id|name|email|object|record|limit|quota|plan|account|are|were|been|being|no|none|null|undefined";
const TENANT_RE = new RegExp(
  `(?<![\\w.@-])(${TENANT_KEYWORDS.join("|")})(?:\\s+(?:id|name|email))?(?:\\s*[:=]\\s*|\\s+)(?!(?:${TENANT_STOP})\\b)(?:'[^']*'|"[^"]*"|\`[^\`]*\`|[^\\s,;]+)`,
  "gi",
);

class Stash {
  private items: string[] = [];
  put(value: string): string {
    this.items.push(value);
    return " \u0002" + indexToLetters(this.items.length - 1) + "\u0002 ";
  }
  restore(text: string): string {
    return text.replace(/\u0002([a-z]+)\u0002/g, (_m, k: string) => this.items[lettersToIndex(k)] ?? "");
  }
}
function indexToLetters(n: number): string {
  let s = "";
  let x = n;
  do {
    s = String.fromCharCode(97 + (x % 26)) + s;
    x = Math.floor(x / 26) - 1;
  } while (x >= 0);
  return s;
}
function lettersToIndex(s: string): number {
  let n = 0;
  for (const ch of s) n = n * 26 + (ch.charCodeAt(0) - 96);
  return n - 1;
}

function isIdSegment(seg: string): boolean {
  if (seg === "") return false;
  if (/^v\d+(?:\.\d+)*$/i.test(seg)) return false;
  if (/^\d+$/.test(seg)) return true;
  if (isOpaqueToken(seg)) return true;
  if (seg.length >= 8 && /\d/.test(seg) && /[A-Za-z]/.test(seg)) return true;
  if (/^[0-9a-z]{24,}$/i.test(seg)) return true;
  return false;
}

/** Sanitise a URL/endpoint path: drop query, fragment, path params and id-like segments (-> "{id}"). */
export function sanitizeEndpointPath(path: string): string {
  const noQuery = path.split(/[?#]/)[0]!;
  const segs = noQuery
    .split("/")
    .filter((s) => s !== "")
    .map((s) => s.split(";")[0]!)
    .filter((s) => s !== "")
    .map((s) => {
      let d = s;
      try {
        d = decodeURIComponent(s);
      } catch {
        /* keep raw */
      }
      d = d.replace(/[^A-Za-z0-9._~@:+,=${}-]/g, "");
      if (d === "") return "";
      return isIdSegment(d) ? "{id}" : d.toLowerCase();
    })
    .filter((s) => s !== "");
  return "/" + segs.join("/");
}

function normaliseTextCore(raw: string, opts: NormalizeOptions): string {
  const stash = new Stash();
  let t = raw.replace(g(ANSI_RE), "");
  t = dropStackFrames(t);
  for (const d of opts.drop ?? []) {
    if (d.length >= 2) t = t.split(d).join(" ");
  }
  t = t.replace(/\u0002/g, " ").replace(/[^\x20-\x7e]+/g, " ");

  // Inline source locations in single-line errors (stack frames on their own lines are dropped above):
  // "(/srv/app/x.js:12:5)", "(file.ts:3:9)", "(node:fs:601:3)" and bare "node:fs:601:3".
  t = t.replace(/\([^()\s]*:\d+:\d+\)/g, " ");
  t = t.replace(/\bnode:[a-z_/]+(?::\d+){1,2}\b/gi, " ");

  // HTTP statuses first (kept), with and without a reason phrase.
  t = t.replace(/\bHTTP\/\d(?:\.\d)?\b/gi, "http");
  t = t.replace(
    /\b(http|https|status|status code|statuscode|status_code|code|error|response|returned|got|received)(\s*[:=]?\s*)([1-5]\d\d)(?![\d.])/gi,
    (_m, k: string, _s: string, n: string) => ` ${k} ${stash.put(n)} `,
  );
  t = t.replace(new RegExp(`(^|\\s)([1-5]\\d\\d)(?=\\s+(?:${STATUS_PHRASES})\\b)`, "gi"), (_m, p: string, n: string) => `${p}${stash.put(n)}`);
  t = t.replace(/^\s*([1-5]\d\d)(?![\d.])/, (_m, n: string) => stash.put(n));

  // URLs: keep only the sanitised path (the endpoint), drop scheme, userinfo, host, query, fragment.
  t = t.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>`)\]}]*/gi, (m) => {
    const rest = m.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    if (/^file:/i.test(m)) return " ";
    const slash = rest.search(/[/?#]/);
    if (slash < 0 || rest[slash] !== "/") return " ";
    const p = sanitizeEndpointPath(rest.slice(slash));
    return p === "/" ? " " : stash.put(p);
  });

  // Emails.
  t = t.replace(g(EMAIL_RE), " ");

  // "POST /v2/charge" endpoints (kept) vs filesystem paths (dropped).
  t = t.replace(new RegExp(`\\b(${METHODS})\\s+((?:https?:\\/\\/\\S+)|\\/[^\\s'"\`<>)\\]},]*)`, "gi"), (m, method: string, p: string) => {
    if (FS_ROOTS.test(p)) return m;
    const sp = sanitizeEndpointPath(p);
    return ` ${method.toLowerCase()} ${stash.put(sp)} `;
  });

  // Tenant-identifying phrases: keep the keyword, drop the value that follows ("for org acme" -> "for org").
  // Conservative list, see TENANT_KEYWORDS. A following stop word ("customer not found") is not a value.
  t = t.replace(TENANT_RE, (_m, kw: string) => ` ${kw} `);

  // Stripe-style ids: lower-case prefix, "_", >=8 alphanumerics with a digit or mixed case (cus_NffrFeUfNV2Hib).
  t = t.replace(/(?<![\w])[a-z]{2,6}_(?=[A-Za-z0-9]*(?:\d|[a-z][A-Z]|[A-Z][a-z]))[A-Za-z0-9]{8,}(?![\w])/g, " ");

  // Timestamps.
  for (const re of TIMESTAMP_RES) t = t.replace(g(re), " ");

  // Windows / unix absolute and home-relative paths, file:// remnants.
  t = t.replace(/\b[A-Za-z]:\\[^\s'"`<>|]*/g, " ");
  t = t.replace(/\\\\[\w.$-]+\\[^\s'"`<>|]*/g, " ");
  t = t.replace(/(?<![\w@.:-])(?:~[\w.-]*|\.{1,2})?\/[^\s'"`<>)\]},;]*/g, (m) => (m === "/" ? m : " "));

  // IPv6, then key=value ids and secrets.
  t = t.replace(g(IPV6_RE), " ");
  t = t.replace(
    /\b(?:request[_ -]?id|req[_ -]?id|trace[_ -]?id|span[_ -]?id|correlation[_ -]?id|x-request-id|session(?:[_ -]?id)?|sid|pid|tid|uid|ray[_ -]?id|transaction[_ -]?id|id)\s*[:=]\s*[^\s,;]+/gi,
    " ",
  );
  t = t.replace(
    /\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|bearer|credentials?)\s*[:=]?\s*(?:bearer\s+)?[^\s,;'"]{6,}/gi,
    " ",
  );
  t = t.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, " ");

  // Users.
  t = t.replace(/\b(?:for|by|as|of)\s+user\s+(?:'[^']*'|"[^"]*"|[^\s,;]+)/gi, " user ");
  t = t.replace(/\b(?:user(?:name)?|login|owner|account)\s*[:=]\s*(?:'[^']*'|"[^"]*"|[^\s,;]+)/gi, " user ");
  t = t.replace(/\b(?:user(?:name)?|role|login)\s+(?:'[^']*'|"[^"]*")/gi, " user ");

  // Line/col suffixes on file names, ip-style host names.
  t = t.replace(/(\.[A-Za-z0-9]{1,6}):\d+(?::\d+)*(?![\w.])/g, "$1");
  t = t.replace(/\b(?:ip|ec2)-\d+(?:-\d+){3}\S*/gi, " ");

  // Quoted strings: keep short identifier-like content, drop anything with spaces or long text.
  t = t.replace(/(?<![\w])(['"`])((?:(?!\1).){0,120})\1(?![\w])/g, (_m, _q: string, inner: string) => {
    const s = inner.trim();
    return /^[\w$.@:/#~+=-]{1,64}$/.test(s) ? ` ${s} ` : " ";
  });

  // Tokens.
  const out: string[] = [];
  for (const rawTok of t.replace(/[()[\]{}<>,;'"`\\|*]/g, " ").split(/\s+/)) {
    if (rawTok === "") continue;
    if (rawTok.includes("\u0002")) {
      out.push(rawTok);
      continue;
    }
    for (const part of rawTok.split(/[=&]/)) {
      const tok = part.replace(/^[:.,;!?=]+/, "").replace(/[:.,;!?=]+$/, "");
      if (tok === "" || /^[-_+/#~@$%^]+$/.test(tok)) continue;
      const kept = keepToken(tok);
      if (kept !== null) out.push(kept);
    }
  }
  let norm = stash.restore(out.join(" "));
  norm = norm.toLowerCase().replace(/\s+/g, " ").trim();
  return norm;
}

function keepToken(tok: string): string | null {
  // numbers, versions, units, hex literals
  if (/^[+-]?\d[\d.,_:/-]*$/.test(tok)) return null;
  if (/^v\d+(?:\.\d+)+/i.test(tok)) return null;
  if (/^0x[0-9a-f]+$/i.test(tok)) return null;
  if (/^\d+[a-z%]{1,4}$/i.test(tok)) return null;
  // host[:port], ip
  const noPort = tok.replace(/:\d{1,5}$/, "");
  if (isHostname(noPort)) return null;
  if (/^[\w.-]+:\d{2,5}$/.test(tok) && /[a-z]/i.test(tok)) return null;
  // paths
  if (tok.includes("/") || tok.includes("\\")) {
    if (/^@[a-z0-9~-][\w.~-]*\/[\w.~-]+$/i.test(tok)) return tok; // scoped npm package
    if (/^\.{0,2}[/\\]|^~|^[A-Za-z]:/.test(tok)) return null;
    const last = tok.split(/[/\\]/).pop()!;
    if (FILE_EXT_RE.test(last) && !/^(?:application|text|image|audio|video|multipart|font)\//i.test(tok)) return null;
    // keep, but drop opaque segments
    return tok
      .split("/")
      .filter((seg) => !isIdSegment(seg) || /^v\d/i.test(seg))
      .join("/");
  }
  if (isOpaqueToken(tok)) return null;
  return tok;
}

/** Normalise free error text to error_norm (not yet length-limited by hash). Pure and synchronous. */
export function normalizeErrorText(raw: string, opts: NormalizeOptions = {}): string {
  return normaliseTextCore(raw, opts);
}

function limit(norm: string): string {
  if (norm.length <= MAX_ERROR_NORM_LENGTH) return norm;
  const cut = norm.slice(0, MAX_ERROR_NORM_LENGTH);
  const sp = cut.lastIndexOf(" ");
  return (sp > 0 ? cut.slice(0, sp) : cut).trim();
}

/** Normalise any supported input to error_norm. Empty results become "unknown_error". */
export function normalizeErrorNorm(input: ErrorInput, opts: NormalizeOptions = {}): string {
  let norm: string;
  if (typeof input === "string") {
    norm = normaliseTextCore(input, opts);
  } else {
    const msgSource = input.message ?? (input.stack ? input.stack : "");
    const msg = msgSource ? normaliseTextCore(msgSource, opts) : "";
    const msgTokens = new Set(msg.split(" "));
    const parts: string[] = [];
    if (typeof input.status === "number" && Number.isInteger(input.status) && input.status >= 100 && input.status <= 599) {
      if (!msgTokens.has(String(input.status))) parts.push(`http ${input.status}`);
    }
    if (input.code) {
      const c = normaliseTextCore(input.code, opts);
      if (c && !c.split(" ").every((x) => msgTokens.has(x))) parts.push(c);
    }
    if (msg) parts.push(msg);
    if (input.symbol) {
      const s = normaliseTextCore(input.symbol, opts);
      if (s && !msg.includes(s)) parts.push(s);
    }
    norm = parts.join(" ").replace(/\s+/g, " ").trim();
  }
  norm = limit(norm.replace(/[^\x21-\x7e ]/g, ""));
  if (norm === "" || !ERROR_NORM_RE.test(norm)) norm = "unknown_error";
  return norm;
}

/** error_sig = SHA-256 hex of error_norm. */
export function errorSigOf(errorNorm: string): Promise<string> {
  return sha256Hex(errorNorm);
}

/** Full pipeline: normalise then hash. */
export async function normalizeError(input: ErrorInput, opts: NormalizeOptions = {}): Promise<NormalizedError> {
  const error_norm = normalizeErrorNorm(input, opts);
  return { error_norm, error_sig: await errorSigOf(error_norm) };
}
