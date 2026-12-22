/**
 * On-device redaction (spec section 7, privacy). Runs before anything leaves the client.
 * Replaces paths, hostnames, user names, emails, tokens and long numbers with fixed placeholders.
 * Pure and synchronous; no Node builtins.
 */

import {
  ANSI_RE,
  EMAIL_RE,
  IPV4_RE,
  IPV6_RE,
  SECRET_PATTERNS,
  UUID_RE,
  g,
  isHostname,
  isOpaqueToken,
} from "./patterns";

export interface RedactOptions {
  /** Literal user names of this machine/account to remove (case-insensitive, whole word). */
  usernames?: readonly string[];
  /** Literal hostnames of this machine to remove. */
  hostnames?: readonly string[];
}

export const PLACEHOLDERS = ["<path>", "<host>", "<user>", "<email>", "<token>", "<num>", "<url>"] as const;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactText(input: string, opts: RedactOptions = {}): string {
  let t = input.replace(g(ANSI_RE), "");

  // Private key blocks (whole body).
  t = t.replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g, "<token>");

  // Credential assignments keep the key, drop the value.
  t = t.replace(
    /\b(password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|authorization|private[_-]?key)(["']?\s*[:=]\s*["']?)(?!<)(?:Bearer\s+|Basic\s+)?[^\s"',;&]{4,}/gi,
    "$1$2<token>",
  );

  // Known credential shapes (everything except the assignment pattern handled above).
  for (const p of SECRET_PATTERNS) {
    if (p.kind === "credential_assignment" || p.kind === "private_key") continue;
    t = t.replace(g(p.re), "<token>");
  }

  // URLs (any scheme) -> one placeholder: scheme, userinfo, host, path and query all go.
  t = t.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>`)\]}]*/gi, "<url>");

  // Emails.
  t = t.replace(g(EMAIL_RE), "<email>");

  // Windows drive and UNC paths.
  t = t.replace(/\b[A-Za-z]:[\\/][^\s'"`<>|]*/g, "<path>");
  t = t.replace(/\\\\[\w.$-]+\\[^\s'"`<>|]*/g, "<path>");
  // Unix absolute, home-relative and dot-relative paths.
  t = t.replace(/(?<![\w/:.@<-])(?:~[\w.-]*|\.{1,2})?\/[^\s'"`<>()[\]{},;|]+/g, "<path>");
  // Relative paths that end in a file name with extension, with optional :line:col.
  t = t.replace(/(?<![\w/@.<-])[\w.@+-]+(?:\/[\w.@+-]+)+\.[A-Za-z0-9]{1,6}(?::\d+)*/g, "<path>");
  // Bare file names with :line:col (location suffix is the giveaway).
  t = t.replace(/(?<![\w/@.<-])[\w.@+-]+\.[A-Za-z0-9]{1,6}:\d+(?::\d+)*/g, "<path>");

  // Known identities of this machine.
  for (const h of opts.hostnames ?? []) {
    if (h.length >= 2) t = t.replace(new RegExp(`(?<![\\w-])${escapeRe(h)}(?![\\w-])`, "gi"), "<host>");
  }

  for (const u of opts.usernames ?? []) {
    if (u.length >= 2) t = t.replace(new RegExp(`(?<![\\w])${escapeRe(u)}(?![\\w])`, "gi"), "<user>");
  }
  // Users named in messages.
  t = t.replace(/\b((?:for|by|as|of)\s+user\s+)(?:'[^']*'|"[^"]*"|(?!<)[^\s,;]+)/gi, "$1<user>");
  t = t.replace(/\b((?:user(?:name)?|login|owner|account)\s*[:=]\s*)(?:'[^']*'|"[^"]*"|(?!<)[^\s,;]+)/gi, "$1<user>");
  t = t.replace(/\b((?:user(?:name)?|login)\s+)(?:'[^']*'|"[^"]*")/gi, "$1<user>");

  // Hostnames: ip-style names, IPv6, IPv4[:port], host:port, dotted names with a known TLD, localhost.
  t = t.replace(/\b(?:ip|ec2)-\d+(?:-\d+){3}[\w.-]*/gi, "<host>");
  t = t.replace(g(IPV6_RE), (m) => (/^[\d:]+$/.test(m) && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(m) ? m : "<host>"));
  t = t.replace(new RegExp(IPV4_RE.source + "(?::\\d{1,5})?", "g"), "<host>");
  t = t.replace(/(?<![\w@./-])[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::\d{1,5})?(?![\w@-])/g, (m) => {
    const noPort = m.replace(/:\d{1,5}$/, "");
    if (isHostname(noPort)) return "<host>";
    if (m !== noPort && /[A-Za-z]/.test(noPort) && !/^\d+$/.test(noPort)) return "<host>"; // host:port
    return m;
  });

  // Long numbers (phone numbers, account numbers, snowflake ids, epoch millis).
  t = t.replace(/(?<![\w.])\+?\d[\d ()-]{8,}\d(?![\w])/g, (m) => (/\d{7,}|\d[\d ()-]*\d/.test(m) && m.replace(/\D/g, "").length >= 7 ? "<num>" : m));
  t = t.replace(/(?<![\w])\d{7,}(?![\w])/g, "<num>");

  // Opaque tokens: uuids, hex, ulids, long mixed runs.
  t = t.replace(g(UUID_RE), "<token>");
  t = t.replace(/[A-Za-z0-9_+/=.-]{8,}/g, (m) => (isOpaqueToken(m) && !/^<.*>$/.test(m) ? "<token>" : m));
  return t;
}

/** Deep-redact every string (values and keys untouched) in a JSON-like value. Returns a copy. */
export function redactDeep<T>(value: T, opts: RedactOptions = {}): T {
  if (typeof value === "string") return redactText(value, opts) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, opts)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v, opts);
    return out as T;
  }
  return value;
}
