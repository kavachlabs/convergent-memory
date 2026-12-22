/**
 * RFC 6962 Merkle tree primitives (pure, no storage). Hashes are lower-case hex strings.
 *   leaf = SHA-256(0x00 || data), node = SHA-256(0x01 || left || right), empty root = SHA-256("").
 *
 * Shared by the Log DO (server) and every client that verifies an InclusionProof
 * (`verifyInclusion` / `verifyInclusionProof`).
 */

import { canonicalFixJson, canonicalJson } from "./canonical";
import { isFixKind, type DigestEntry } from "./claim";
import { LOG_LEAF_PREFIX, LOG_NODE_PREFIX } from "./constants";
import type { ConsistencyProof, InclusionProof, PromotionRecord, TreeHead } from "./events";
import { HEX64_RE, fromBase64Url, fromHex, sha256, toHex, utf8 } from "./ids";
import { isPublicKey, signBytes, verifyBytes } from "./sign";
import { isValidErrorSigs } from "./validate";

export async function leafHash(leaf: string | Uint8Array): Promise<string> {
  const data = typeof leaf === "string" ? utf8(leaf) : leaf;
  const buf = new Uint8Array(data.length + 1);
  buf[0] = LOG_LEAF_PREFIX;
  buf.set(data, 1);
  return toHex(await sha256(buf));
}

export async function nodeHash(left: string, right: string): Promise<string> {
  const l = fromHex(left);
  const r = fromHex(right);
  const buf = new Uint8Array(1 + l.length + r.length);
  buf[0] = LOG_NODE_PREFIX;
  buf.set(l, 1);
  buf.set(r, 1 + l.length);
  return toHex(await sha256(buf));
}

export async function emptyRoot(): Promise<string> {
  return toHex(await sha256(new Uint8Array(0)));
}

/** Largest power of two strictly less than n (n >= 2). */
export function splitPoint(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

/** Hash of the subtree over leaves [start, start+len). Supplied by a storage backend or a test array. */
export type RangeHash = (start: number, len: number) => Promise<string>;

/** Reference implementation: MTH over an array of leaf HASHES (already prefixed with 0x00). O(n). */
export async function rootFromLeaves(leafHashes: readonly string[]): Promise<string> {
  if (leafHashes.length === 0) return emptyRoot();
  const mth = async (lo: number, hi: number): Promise<string> => {
    if (hi - lo === 1) return leafHashes[lo]!;
    const k = splitPoint(hi - lo);
    return nodeHash(await mth(lo, lo + k), await mth(lo + k, hi));
  };
  return mth(0, leafHashes.length);
}

/** RFC 6962 section 2.1.1 PATH(index, D[size]), leaf-to-root, using a range-hash oracle. */
export async function auditPath(index: number, size: number, rangeHash: RangeHash): Promise<string[]> {
  if (!Number.isInteger(index) || !Number.isInteger(size) || index < 0 || index >= size) {
    throw new RangeError("auditPath: index out of range");
  }
  const path: string[] = [];
  const walk = async (m: number, start: number, n: number): Promise<void> => {
    if (n === 1) return;
    const k = splitPoint(n);
    if (m < k) {
      await walk(m, start, k);
      path.push(await rangeHash(start + k, n - k));
    } else {
      await walk(m - k, start + k, n - k);
      path.push(await rangeHash(start, k));
    }
  };
  await walk(index, 0, size);
  return path;
}

/** Convenience: audit path over an in-memory leaf-hash array (tests / small trees). */
export function auditPathFromLeaves(index: number, leafHashes: readonly string[]): Promise<string[]> {
  const rh: RangeHash = (start, len) => rootFromLeaves(leafHashes.slice(start, start + len));
  return auditPath(index, leafHashes.length, rh);
}

/** RFC 9162 section 2.1.3.2 inclusion verification. Never throws on malformed input; returns false. */
export async function verifyInclusion(
  leaf: string,
  index: number,
  size: number,
  path: readonly string[],
  root: string,
): Promise<boolean> {
  try {
    if (!Number.isInteger(index) || !Number.isInteger(size) || index < 0 || index >= size) return false;
    let fn = index;
    let sn = size - 1;
    let r = leaf;
    for (const p of path) {
      if (sn === 0) return false;
      if (fn % 2 === 1 || fn === sn) {
        r = await nodeHash(p, r);
        if (fn % 2 === 0) {
          while (fn % 2 === 0 && fn !== 0) {
            fn = Math.floor(fn / 2);
            sn = Math.floor(sn / 2);
          }
        }
      } else {
        r = await nodeHash(r, p);
      }
      fn = Math.floor(fn / 2);
      sn = Math.floor(sn / 2);
    }
    return sn === 0 && r === root;
  } catch {
    return false;
  }
}

/**
 * Verify a whole InclusionProof as served by GET /v1/log/proof: the leaf hash is recomputed from
 * canonicalJson(proof.event) (so the event cannot be swapped), it must equal proof.leaf_hash, the
 * event must be about proof.claim_id (an override's event_id), and the audit path must lead to proof.root. Pass `expectedRoot`
 * (e.g. a published daily root) to also pin the root. Never throws.
 */
export async function verifyInclusionProof(proof: InclusionProof, expectedRoot?: string): Promise<boolean> {
  try {
    if (!proof || typeof proof !== "object" || !proof.event) return false;
    // A promotion/demotion/retirement is proved by claim_id; reputation_override and reputation_run by event_id (stored in the same column).
    const id =
      proof.event.type === "reputation_override" || proof.event.type === "reputation_run"
        ? proof.event.event_id
        : proof.event.claim_id;
    if (id !== proof.claim_id) return false;
    const leaf = await leafHash(canonicalJson(proof.event));
    if (leaf !== proof.leaf_hash) return false;
    if (expectedRoot !== undefined && expectedRoot !== proof.root) return false;
    return verifyInclusion(leaf, proof.leaf_index, proof.tree_size, proof.audit_path, proof.root);
  } catch {
    return false;
  }
}

/**
 * R3 / M5: Verify that a logged PromotionRecord binds to the exact DigestEntry served for `room`
 * (identity, room, error/section/version/tier/kind, canonical fix, and distinct principal/vendor counts).
 * Never throws.
 */
export function promotionMatchesDigestEntry(record: PromotionRecord, room: string, entry: DigestEntry): boolean {
  try {
    if (!record || typeof record !== "object" || !entry || typeof entry !== "object") return false;
    if (record.type !== "promotion") return false;
    if (
      record.room !== room ||
      record.claim_id !== entry.claim_id ||
      record.cluster_id !== entry.cluster_id ||
      record.error_sig !== entry.error_sig ||
      record.section_hash !== entry.section_hash ||
      record.version_range !== entry.version_range ||
      record.risk_tier !== entry.risk_tier ||
      record.kind !== entry.kind
    ) {
      return false;
    }
    if (!isFixKind(record.kind)) return false;
    if ((record.error_sigs === undefined) !== (entry.error_sigs === undefined)) {
      return false;
    }
    if (record.error_sigs !== undefined && entry.error_sigs !== undefined) {
      if (!isValidErrorSigs(record.error_sigs, record.error_sig)) return false;
      if (!isValidErrorSigs(entry.error_sigs, entry.error_sig)) return false;
      if (
        record.error_sigs.length !== entry.error_sigs.length ||
        record.error_sigs.some((s, i) => s !== entry.error_sigs![i])
      ) {
        return false;
      }
    }
    if (!record.fix || typeof record.fix !== "object" || !entry.fix || typeof entry.fix !== "object") return false;
    if (canonicalFixJson(record.kind, record.fix as never) !== canonicalFixJson(entry.kind, entry.fix as never)) {
      return false;
    }
    if (
      !Array.isArray(record.principals) ||
      !Array.isArray(record.vendors) ||
      typeof entry.principals !== "number" ||
      typeof entry.vendors !== "number"
    ) {
      return false;
    }
    if (!record.principals.every((p) => typeof p === "string") || !record.vendors.every((v) => typeof v === "string")) {
      return false;
    }
    if (new Set(record.principals).size !== record.principals.length || record.principals.length !== entry.principals) {
      return false;
    }
    if (new Set(record.vendors).size !== record.vendors.length || record.vendors.length !== entry.vendors) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Consistency proofs (RFC 6962 section 2.1.2, verification per RFC 9162 section 2.1.4.2)
// ---------------------------------------------------------------------------------------------

/**
 * PROOF(m, D[n]): hashes proving the tree of size m is a prefix of the tree of size n (0 <= m <= n).
 * Empty for m == 0 or m == n. Uses a range-hash oracle, so it costs O(log n) lookups on the Log DO.
 */
export async function consistencyPath(m: number, n: number, rangeHash: RangeHash): Promise<string[]> {
  if (!Number.isInteger(m) || !Number.isInteger(n) || m < 0 || m > n) throw new RangeError("consistencyPath: bad sizes");
  if (m === 0 || m === n) return [];
  const out: string[] = [];
  // SUBPROOF(m, D[start, start+len), b), appended in RFC order (deepest first).
  const sub = async (m: number, start: number, len: number, b: boolean): Promise<void> => {
    if (m === len) {
      if (!b) out.push(await rangeHash(start, len));
      return;
    }
    const k = splitPoint(len);
    if (m <= k) {
      await sub(m, start, k, b);
      out.push(await rangeHash(start + k, len - k));
    } else {
      await sub(m - k, start + k, len - k, false);
      out.push(await rangeHash(start, k));
    }
  };
  await sub(m, 0, n, true);
  return out;
}

/** Convenience: consistency path over an in-memory leaf-hash array (tests / small trees). */
export function consistencyPathFromLeaves(m: number, leafHashes: readonly string[]): Promise<string[]> {
  const rh: RangeHash = (start, len) => rootFromLeaves(leafHashes.slice(start, start + len));
  return consistencyPath(m, leafHashes.length, rh);
}

/**
 * Verify that the tree with root `fromRoot` over `fromSize` leaves is a prefix of the tree with root `toRoot` over
 * `toSize` leaves. RFC 9162 section 2.1.4.2; sizes 0 and equal sizes need an empty path. Never throws.
 */
export async function verifyConsistency(
  fromSize: number,
  toSize: number,
  fromRoot: string,
  toRoot: string,
  path: readonly string[],
): Promise<boolean> {
  try {
    if (!Number.isSafeInteger(fromSize) || !Number.isSafeInteger(toSize) || fromSize < 0 || fromSize > toSize) return false;
    if (typeof fromRoot !== "string" || typeof toRoot !== "string" || !Array.isArray(path)) return false;
    if (!HEX64_RE.test(fromRoot) || !HEX64_RE.test(toRoot) || !path.every((p) => typeof p === "string" && HEX64_RE.test(p)))
      return false;
    if (fromSize === 0) return path.length === 0 && fromRoot === (await emptyRoot());
    if (fromSize === toSize) return path.length === 0 && fromRoot === toRoot;
    if (path.length === 0) return false;
    const p = (fromSize & (fromSize - 1)) === 0 ? [fromRoot, ...path] : [...path];
    let fn = fromSize - 1;
    let sn = toSize - 1;
    while (fn % 2 === 1) {
      fn = Math.floor(fn / 2);
      sn = Math.floor(sn / 2);
    }
    let fr = p[0]!;
    let sr = p[0]!;
    for (const c of p.slice(1)) {
      if (sn === 0) return false;
      if (fn % 2 === 1 || fn === sn) {
        fr = await nodeHash(c, fr);
        sr = await nodeHash(c, sr);
        if (fn % 2 === 0) {
          while (fn % 2 === 0 && fn !== 0) {
            fn = Math.floor(fn / 2);
            sn = Math.floor(sn / 2);
          }
        }
      } else {
        sr = await nodeHash(sr, c);
      }
      fn = Math.floor(fn / 2);
      sn = Math.floor(sn / 2);
    }
    return sn === 0 && fr === fromRoot && sr === toRoot;
  } catch {
    return false;
  }
}

/** Verify a ConsistencyProof as served by GET /v1/log/consistency. Never throws. */
export function verifyConsistencyProof(p: ConsistencyProof): Promise<boolean> {
  if (!p || typeof p !== "object") return Promise.resolve(false);
  return verifyConsistency(p.from_size, p.to_size, p.from_root, p.to_root, p.path);
}

// ---------------------------------------------------------------------------------------------
// Signed tree heads (LOG_SIGNING_KEY)
// ---------------------------------------------------------------------------------------------

/** Domain tag of the tree-head signing input. */
export const TREE_HEAD_TAG = "cm/tree-head/v1";

/**
 * Bytes the log signs for a tree head: utf8("cm/tree-head/v1\n<tree_size>\n<root>\n<at>").
 * Structurally disjoint from every other signing input: claims, receipts and agent tokens are all
 * utf8(canonicalJson(object)) and so begin with "{", while this begins with the ASCII tag "cm/". A signature
 * over one can therefore never verify as the other. Throws on a malformed head.
 */
export function treeHeadSigningInput(h: Pick<TreeHead, "tree_size" | "root" | "at">): Uint8Array {
  if (!Number.isSafeInteger(h.tree_size) || h.tree_size < 0) throw new TypeError("treeHeadSigningInput: bad tree_size");
  if (typeof h.root !== "string" || !HEX64_RE.test(h.root)) throw new TypeError("treeHeadSigningInput: bad root");
  if (!Number.isSafeInteger(h.at) || h.at < 0) throw new TypeError("treeHeadSigningInput: bad at");
  return utf8(`${TREE_HEAD_TAG}\n${h.tree_size}\n${h.root}\n${h.at}`);
}

/** Sign {tree_size, root, at} with the log's PKCS#8 private key. */
export async function signTreeHead(
  h: Pick<TreeHead, "tree_size" | "root" | "at">,
  logPrivateKey: string,
  logPublicKey: string,
): Promise<TreeHead> {
  const sig = await signBytes(logPrivateKey, treeHeadSigningInput(h));
  return { tree_size: h.tree_size, root: h.root, at: h.at, log_key: logPublicKey, sig };
}

/**
 * Verify a signed tree head. Pass `expectedKey` (the published log key) to pin it; without it only
 * self-consistency is checked, which proves nothing against the operator. Never throws.
 */
export async function verifyTreeHead(h: TreeHead, expectedKey?: string): Promise<boolean> {
  try {
    if (!h || typeof h !== "object" || !isPublicKey(h.log_key)) return false;
    if (expectedKey !== undefined && h.log_key !== expectedKey) return false;
    return await verifyBytes(h.log_key, treeHeadSigningInput(h), h.sig);
  } catch {
    return false;
  }
}

/** Raw base64url public key of a PKCS#8 Ed25519 private key (needs an extractable import: JWK `x`). */
export async function publicKeyOfPkcs8(privateKey: string): Promise<string> {
  const bytes = fromBase64Url(privateKey) as Uint8Array<ArrayBuffer>;
  const key = await crypto.subtle.importKey("pkcs8", bytes, { name: "Ed25519" }, true, ["sign"]);
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
  if (typeof jwk.x !== "string") throw new TypeError("publicKeyOfPkcs8: no public part");
  return jwk.x.replace(/=+$/, "");
}
