import type { DigestEntry } from "@cm/shared";

/** Test helper: a valid DigestEntry. */
export function entry(over: Partial<DigestEntry> & Record<string, unknown> = {}): DigestEntry {
  return {
    claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    cluster_id: "cl_1",
    error_sig: "a".repeat(64),
    section_hash: "b".repeat(64),
    version_range: ">=5.0.0 <6",
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
    risk_tier: 1,
    state: "active",
    principals: 3,
    vendors: 2,
    evidence: { before_status: 400, after_status: 200 },
    promoted_at: 1_700_000_000_000,
    log_index: 7,
    ...over,
  } as DigestEntry;
}
