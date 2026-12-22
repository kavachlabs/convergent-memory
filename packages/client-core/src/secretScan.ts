/**
 * Secret scanner (spec section 7): rejects payloads that still look like credentials after redaction.
 * Runs on the exact JSON that would leave the device. Known-benign identifiers are allowed:
 * 64-hex hashes (section_hash, error_sig, env_hash), claim ids and op ids.
 */

import { err, ok, type Result } from "@cm/shared";
import { SECRET_PATTERNS, shannonEntropy } from "./patterns";

export interface SecretFinding {
  kind: string;
}

export class SecretDetectedError extends Error {
  readonly kinds: readonly string[];
  constructor(kinds: readonly string[]) {
    super("payload looks like it contains credentials: " + kinds.join(","));
    this.name = "SecretDetectedError";
    this.kinds = kinds;
  }
}

const ALLOWED_RES: readonly RegExp[] = [
  /\b[0-9a-f]{64}\b/g,
  /\bclm_[0-9A-HJKMNP-TV-Z]{26}\b/g,
  /\bop_[0-9A-Za-z_-]{16,64}\b/g,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, // uuids are ids, not credentials
];

function stringsOf(value: unknown, out: string[], depth = 0): void {
  if (depth > 20) return;
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsOf(v, out, depth + 1);
  else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k);
      stringsOf(v, out, depth + 1);
    }
  }
}

/** Scan one string. Returns the distinct kinds of credential found (empty if clean). */
export function scanString(text: string): SecretFinding[] {
  const kinds = new Set<string>();
  for (const p of SECRET_PATTERNS) if (p.re.test(text)) kinds.add(p.kind);
  let rest = text;
  for (const re of ALLOWED_RES) rest = rest.replace(re, " ");
  for (const m of rest.matchAll(/[A-Za-z0-9+/_=-]{24,}/g)) {
    const tok = m[0];
    if (/^[0-9a-f]{32,}$/i.test(tok)) {
      kinds.add("long_hex");
      continue;
    }
    const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(tok)).length;
    if (classes >= 2 && shannonEntropy(tok) >= 4.0) kinds.add("high_entropy");
  }
  return [...kinds].map((kind) => ({ kind }));
}

/** Scan every string (keys and values) in a JSON-like payload. */
export function scanForSecrets(payload: unknown): SecretFinding[] {
  const strs: string[] = [];
  stringsOf(payload, strs);
  const kinds = new Set<string>();
  for (const s of strs) for (const f of scanString(s)) kinds.add(f.kind);
  return [...kinds].map((kind) => ({ kind }));
}

export function containsSecret(payload: unknown): boolean {
  return scanForSecrets(payload).length > 0;
}

/** Throws SecretDetectedError if the payload looks like it holds credentials. The message never echoes the payload. */
export function assertNoSecrets(payload: unknown): void {
  const f = scanForSecrets(payload);
  if (f.length > 0) throw new SecretDetectedError(f.map((x) => x.kind));
}

/** Result form of assertNoSecrets (static message, kind list in the path field). */
export function checkNoSecrets(payload: unknown): Result<true> {
  const f = scanForSecrets(payload);
  return f.length === 0 ? ok(true) : err("bad_format", f.map((x) => x.kind).join(","), "payload looks like it contains credentials");
}
