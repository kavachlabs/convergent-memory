/**
 * Identifier helpers: ULID-style ids (Crockford base32, 48-bit ms time + 80 random bits),
 * claim ids (`clm_`), op ids (`op_`), deterministic op ids, fix-centric cluster keys, and hashing helpers.
 * Uses only Web Crypto + TextEncoder (present in Workers, browsers and Node >= 20).
 */

import { canonicalFixJson } from "./canonical";
import { isFixKind, type FixByKind, type FixKind } from "./claim";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const CLAIM_ID_RE = /^clm_[0-9A-HJKMNP-TV-Z]{26}$/;
export const OP_ID_RE = /^op_[0-9A-Za-z_-]{16,64}$/;
export const HEX64_RE = /^[0-9a-f]{64}$/;

function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/**
 * ULID string (26 chars). Monotonic within a millisecond is NOT guaranteed; ids are unique by randomness.
 * `now` and `rand` are injectable for tests.
 */
export function ulid(now: number = Date.now(), rand: (n: number) => Uint8Array = randomBytes): string {
  if (!Number.isInteger(now) || now < 0 || now > 2 ** 48 - 1) throw new RangeError("ulid: bad time");
  let out = "";
  let t = now;
  const time: string[] = [];
  for (let i = 0; i < 10; i++) {
    time.push(CROCKFORD[t % 32]!);
    t = Math.floor(t / 32);
  }
  out = time.reverse().join("");
  const r = rand(10); // 80 bits -> 16 base32 chars
  let bits = 0;
  let acc = 0;
  for (const byte of r) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(acc >> bits) & 31]!;
    }
    acc &= (1 << bits) - 1;
  }
  return out;
}

/** Millisecond timestamp encoded in a ULID (or a prefixed id such as clm_...). */
export function ulidTime(id: string): number {
  const u = id.includes("_") ? id.slice(id.indexOf("_") + 1) : id;
  let t = 0;
  for (const c of u.slice(0, 10)) {
    const v = CROCKFORD.indexOf(c);
    if (v < 0) throw new RangeError("ulidTime: bad id");
    t = t * 32 + v;
  }
  return t;
}

/** New claim id: `clm_` + ULID. */
export function newClaimId(now?: number): string {
  return "clm_" + ulid(now);
}

export function isClaimId(s: unknown): s is string {
  return typeof s === "string" && CLAIM_ID_RE.test(s);
}

/** New random idempotency key for a mutating RPC: `op_` + ULID. Reuse the same value on retry. */
export function opId(now?: number): string {
  return "op_" + ulid(now);
}

export function isOpId(s: unknown): s is string {
  return typeof s === "string" && OP_ID_RE.test(s);
}

/**
 * Deterministic op id from parts, e.g. deriveOpId("promote", roomId, clusterId). Use when a retry may
 * happen from a different execution (alarm re-run, failover) and must still dedupe.
 * Result: `op_` + first 32 hex chars of SHA-256 over the parts joined by U+001F.
 */
export async function deriveOpId(...parts: string[]): Promise<string> {
  const h = await sha256Hex(parts.join("\u001f"));
  return "op_" + h.slice(0, 32);
}

const te = new TextEncoder();

export function utf8(s: string): Uint8Array {
  return te.encode(s);
}

export function toHex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

export function fromHex(h: string): Uint8Array {
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) throw new RangeError("fromHex: bad hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  const buf = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return new Uint8Array(buf);
}

/** Lower-case hex SHA-256 of a UTF-8 string or bytes. */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return toHex(await sha256(data));
}

export const FIX_CLUSTER_DOMAIN = "fix_cluster\0";

/**
 * Fix-centric cluster key: 64-lowercase-hex SHA-256 over domain-separated canonical `(kind, canonicalFixJson(kind, fix))`.
 * Independent of `error_sig` so different error wordings (`tsc`, Node, Bun) for the exact same canonical fix converge.
 */
export async function fixClusterKey(kind: FixKind, fix: unknown): Promise<string> {
  if (!isFixKind(kind)) throw new TypeError("fixClusterKey: unknown fix kind");
  return sha256Hex(FIX_CLUSTER_DOMAIN + kind + "\0" + canonicalFixJson(kind, fix as FixByKind[typeof kind]));
}

/** base64url without padding. */
export function toBase64Url(b: Uint8Array): string {
  let bin = "";
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new RangeError("fromBase64Url: bad input");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
