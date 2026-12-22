/**
 * Promotion / demotion / retirement events (section 6) and transparency-log types (section 7).
 * Events are appended to the Log DO, fed to the dream pipeline and the graph store.
 */

import { canonicalJson } from "./canonical";
import type { PromotableTier } from "./constants";
import type { ClaimStateChange, FixByKind, FixKind, PromotedState } from "./claim";
import { sha256Hex } from "./ids";

/** One organisation's contribution to a promoted cluster (signature kept for the log). */
export interface Contribution {
  org: string;
  vendor: string;
  harness: string;
  agent_key: string;
  /** The staged claim id this contribution came from. */
  staged_claim_id: string;
  /** base64url Ed25519 signature over canonicalClaimJson(staged claim). */
  sig: string;
  /**
   * hex SHA-256 of the exact signed bytes (utf8(canonicalClaimJson(staged claim))). The Room DO keeps those bytes
   * (never published: error_norm can carry tenant detail) so an auditor given them can check `sig` and this hash.
   */
  claim_hash: string;
}

interface EventBase {
  /** "evt_" + ULID. */
  event_id: string;
  room: string;
  /** Promoted claim id. */
  claim_id: string;
  cluster_id: string;
  /** Server time (ms). */
  at: number;
  /** Room digest version after this event. */
  digest_version: number;
}

export type PromotionRecord = EventBase & {
  type: "promotion";
  error_sig: string;
  /** Sorted, deduplicated 64-lowercase-hex error_sig aliases (1..16 max, includes error_sig when present). */
  error_sigs?: string[];
  section_hash: string;
  version_range: string;
  risk_tier: PromotableTier;
  /** Sorted, distinct org ids. */
  principals: string[];
  /** Sorted, distinct model vendors. */
  vendors: string[];
  /** Sorted, distinct trust clusters. */
  trust_clusters: string[];
  contributions: Contribution[];
  /**
   * N1: salted commitment to the room's PRIVATE promotion-candidate list (live but uncounted orgs that staged the same
   * fix before promotion): candidatesCommitment(salt, candidates), hex SHA-256. Present on every promotion (also with
   * zero candidates) so it reveals nothing, not even a count. Absent on events logged before fix round 2.
   */
  candidates_commitment?: string;
} & { [K in FixKind]: { kind: K; fix: FixByKind[K] } }[FixKind];

export type DemotionReason = "failed_receipts" | "section_changed";
export interface DemotionRecord extends EventBase {
  type: "demotion";
  from: PromotedState;
  to: Exclude<ClaimStateChange, "retired">;
  reason: DemotionReason;
}

export type RetirementReason = "docs_fix_merged" | "section_changed" | "superseded";
export interface RetirementRecord extends EventBase {
  type: "retirement";
  from: PromotedState;
  to: "retired";
  reason: RetirementReason;
}

/** Spec name: every promotion, demotion and retirement event. Discriminated on `type`. */
export type PromotionEvent = PromotionRecord | DemotionRecord | RetirementRecord;
export type PromotionEventType = PromotionEvent["type"];

/** A log leaf. leaf_hash = hex SHA-256(0x00 || utf8(canonicalJson(event))). */
export interface LogEntry {
  index: number;
  leaf_hash: string;
  /** A promotion or a reputation override (discriminate on `type`). */
  event: LogLeafEvent;
  appended_at: number;
}

/** Signed tree head: root over the first `tree_size` leaves. */
export interface TreeHead {
  tree_size: number;
  /** hex SHA-256 Merkle root (RFC 6962 hashing). Empty tree: SHA-256 of "". */
  root: string;
  at: number;
  /** base64url Ed25519 public key of the log (LOG_SIGNING_KEY). */
  log_key: string;
  /** base64url Ed25519 signature over treeHeadSigningInput({tree_size, root, at}). */
  sig: string;
}

/** RFC 6962 consistency proof between two tree sizes (GET /v1/log/consistency?from=&to=). */
export interface ConsistencyProof {
  from_size: number;
  to_size: number;
  from_root: string;
  to_root: string;
  /** hex hashes, RFC 6962 section 2.1.2 order. */
  path: string[];
}

/**
 * One receipt as forwarded Room DO -> dream worker (POST /receipts), already verified by the gateway and the Room DO.
 * `sig` is the agent's signature over receiptSigningInput(input) so the dream worker can re-check it against agent_key.
 */
export interface ForwardedReceipt {
  input: import("./claim").ReceiptInput;
  sig: string;
  agent_key: string;
  org: string;
  /** Weight the room applied (reputation at flush time). */
  weight: number;
  /**
   * N7 / C1 residual: the org-signed agent token the receipt was submitted with. The dream worker verifies it against
   * the org's public key and checks it names `org` and `agent_key`, so an EVENTS_TOKEN holder cannot attribute
   * receipts signed by a key of its own to an org. Receipts without one are dropped by the dream worker.
   */
  token?: string;
}

/** Body of POST /receipts on the dream worker. Deduplicate per (org, claim_id) on receipt. */
export interface ReceiptBatch {
  /** "rb_" + ULID; Idempotency-Key. */
  batch_id: string;
  room: string;
  receipts: ForwardedReceipt[];
}

/** RFC 6962 audit path for the latest event of a claim. */
export interface InclusionProof {
  claim_id: string;
  event: LogLeafEvent;
  leaf_index: number;
  leaf_hash: string;
  tree_size: number;
  /** Sibling hashes (hex) from leaf to root. */
  audit_path: string[];
  root: string;
}

/**
 * A reputation write that did NOT come from the nightly computation (H5 / M5 / N9): an operator override through
 * /v1/admin/principals/* (`admin`) or a write over the internal RoomsService route (`rpc`). The Principal DO appends
 * one to the transparency log BEFORE it applies the write, so the override is part of the signed, append-only history
 * and the operator cannot rewrite the audit trail by editing the Principal DO alone. Leaf = canonicalJson(record).
 */
export type ReputationOverrideSource = "admin" | "rpc";
export interface ReputationOverrideRecord {
  type: "reputation_override";
  /** "evt_" + ULID. */
  event_id: string;
  org: string;
  source: ReputationOverrideSource;
  /** The score written (already clamped to [0, 1]). */
  score: number;
  cluster: string;
  prev_score: number | null;
  prev_cluster: string | null;
  /** Server time (ms). */
  at: number;
}

/**
 * R4: Commitment to the inputs of a nightly reputation computation (edges, principals, founders). Logged to the
 * transparency log before writing scores so caller-supplied inputs are publicly committed and auditable.
 * Leaf = canonicalJson(record).
 */
export interface ReputationRunRecord {
  type: "reputation_run";
  /** "evt_" + ULID. */
  event_id: string;
  /** hex SHA-256 of the canonicalised edges + principals input. */
  edges_hash: string;
  edge_count: number;
  principal_count: number;
  /** Sorted founder org ids. */
  founders: string[];
  /** Server time (ms). */
  at: number;
}

/**
 * R12: Derive a log opId for a reputation override that binds `baseOpId` to (score, cluster, source),
 * preventing an opId collision from returning an old log index for different override values.
 */
export async function overrideLogOpId(
  baseOpId: string,
  score: number,
  cluster: string,
  source: ReputationOverrideSource,
): Promise<string> {
  const hash = await sha256Hex(canonicalJson([baseOpId, score, cluster, source]));
  return "op_" + hash.slice(0, 32);
}

/**
 * Every leaf type in the transparency log, discriminated on `type` (`LogEntry.event`, `InclusionProof.event`). A proof
 * looked up by id may be for a reputation override or run (its event_id): check `type` before relying on it as a promotion.
 */
export type LogLeafEvent = PromotionEvent | ReputationOverrideRecord | ReputationRunRecord;

/** N1: one promotion candidate (private to the room; forwarded only to the dream worker). */
export interface PromotionCandidate {
  org: string;
  /** The candidate's earliest successful staged claim in the promoted cluster. */
  staged_claim_id: string;
  /** hex SHA-256 of that claim's exact signed bytes (as Contribution.claim_hash). */
  claim_hash: string;
}

/**
 * N1: body of POST /candidates on the dream worker (sibling of /receipts, same EVENTS_TOKEN). The full candidate list
 * of one promoted claim plus the salt, so the dream worker can check it against the logged candidates_commitment.
 */
export interface CandidateBatch {
  /** "cb_" + ULID; Idempotency-Key. */
  batch_id: string;
  room: string;
  /** The promoted claim id. */
  claim_id: string;
  /** base64url random salt of the commitment. */
  salt: string;
  candidates: PromotionCandidate[];
}
