/**
 * Local digest filtering (spec section 7, "Lookups reveal little"): the client fetches a room's whole
 * digest and filters it locally by exact keys (error_sig, section_hash, version). The error never goes
 * to the server; serving never uses semantic similarity.
 */

import { satisfies, type Digest, type DigestEntry } from "@cm/shared";

export interface DigestQuery {
  /** SHA-256 hex of the caller's normalised error (see errorSig.ts). */
  error_sig?: string;
  /** Hash of the section the caller is reading. */
  section_hash?: string;
  /** Version the caller uses (exact, e.g. "5.1.0", or partial "20.19"). */
  version?: string;
}

export interface FilterOptions {
  /**
   * If the caller's version is unknown, keep entries instead of dropping them. Default false: a claim is
   * live only while the caller's version is inside its range, so unknown means not provably live.
   */
  allowUnknownVersion?: boolean;
}

/** True when `errorSig` matches the primary `entry.error_sig` or any alias in `entry.error_sigs`. */
export function entryMatchesErrorSig(entry: Pick<DigestEntry, "error_sig" | "error_sigs">, errorSig: string): boolean {
  if (entry.error_sig === errorSig) return true;
  return Array.isArray(entry.error_sigs) && entry.error_sigs.includes(errorSig);
}

/**
 * Entries that match every key supplied. At least one of error_sig / section_hash is required (a bare
 * version never matches everything). Only `active` entries are returned. Sorted by convergence strength
 * (principals, vendors), then recency, then claim_id for a stable order.
 */
export function filterDigest(digest: Digest, query: DigestQuery, opts: FilterOptions = {}): DigestEntry[] {
  if (query.error_sig === undefined && query.section_hash === undefined) return [];
  const claims = Array.isArray(digest?.claims) ? digest.claims : [];
  const out = claims.filter((e) => {
    if (e.state !== "active") return false;
    if (query.error_sig !== undefined && !entryMatchesErrorSig(e, query.error_sig)) return false;
    if (query.section_hash !== undefined && e.section_hash !== query.section_hash) return false;
    if (query.version === undefined) return opts.allowUnknownVersion === true;
    return satisfies(query.version, e.version_range);
  });
  return out.sort(
    (a, b) =>
      b.principals - a.principals ||
      b.vendors - a.vendors ||
      b.promoted_at - a.promoted_at ||
      (a.claim_id < b.claim_id ? -1 : a.claim_id > b.claim_id ? 1 : 0),
  );
}
