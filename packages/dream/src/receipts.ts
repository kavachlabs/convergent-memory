/**
 * POST /receipts (review C1 / H5): the Room DO forwards the receipts it aggregated as a ReceiptBatch. Each
 * ForwardedReceipt carries the agent's own signature AND (N7, closing the C1 residual) the org-signed agent token it was
 * submitted with. The dream worker re-verifies both instead of trusting the transport: the agent signature against
 * agent_key, and the token against the org's bound public key (RoomsService.orgPublicKeys), which must name the same
 * org and agent_key. An EVENTS_TOKEN holder can therefore no longer attribute receipts signed by a key of its own to
 * an org: it would need a token the org signed for that key. Malformed, unsigned or token-less receipts are dropped;
 * per (org, claim_id) the latest `at` wins (as in the room and the graph).
 *
 * The token is checked for signature, format, lifetime (`iat - CLOCK_SKEW_MS <= input.at <= exp + CLOCK_SKEW_MS`, R10),
 * and org cut-off (`tokens_not_before` / `rotated_at` when provided). Revocation is the room's job: it forwards only
 * receipts whose agent passes agentStatus at flush time. Raw bearer tokens are never retained once verified.
 *
 * POST /candidates (N1): parseCandidateBatch + candidateCommitmentOf, see worker.ts.
 */

import {
  CLAIM_ID_RE,
  CLOCK_SKEW_MS,
  HEX64_RE,
  ORG_ID_RE,
  VERSION_STRING_RE,
  isPublicKey,
  isValidRoomId,
  MAX_PROMOTION_CANDIDATES,
  candidatesCommitment,
  peekAgentToken,
  verifyAgentToken,
  verifyReceiptSignature,
  type CandidateBatch,
  type ForwardedReceipt,
  type PromotionCandidate,
  type ReceiptBatch,
  type ReceiptInput,
} from "@cm/shared";
import type { ReceiptRecord } from "./graph/ingest";

export const MAX_RECEIPT_BATCH = 1000;
const BATCH_ID_RE = /^rb_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Closed shape of a ReceiptBatch; null if malformed. Individual receipts are checked by verifyReceiptBatch. */
export function parseReceiptBatch(v: unknown): ReceiptBatch | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.batch_id !== "string" || !BATCH_ID_RE.test(o.batch_id)) return null;
  if (!isValidRoomId(o.room)) return null;
  if (!Array.isArray(o.receipts) || o.receipts.length > MAX_RECEIPT_BATCH) return null;
  return { batch_id: o.batch_id, room: o.room, receipts: o.receipts as ForwardedReceipt[] };
}

function receiptInput(v: unknown, now: number): ReceiptInput | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join(",") !== "at,claim_id,env_hash,resolved,version") return null;
  if (typeof o.claim_id !== "string" || !CLAIM_ID_RE.test(o.claim_id)) return null;
  if (typeof o.resolved !== "boolean") return null;
  if (typeof o.version !== "string" || o.version.length > 64 || !VERSION_STRING_RE.test(o.version)) return null;
  if (typeof o.env_hash !== "string" || !HEX64_RE.test(o.env_hash)) return null;
  if (typeof o.at !== "number" || !Number.isSafeInteger(o.at) || o.at < 0 || o.at > now + CLOCK_SKEW_MS) return null;
  return { claim_id: o.claim_id, resolved: o.resolved, version: o.version, env_hash: o.env_hash, at: o.at };
}

export interface VerifiedReceipts {
  records: ReceiptRecord[];
  /** Dropped: malformed, bad signature, missing / bad / mismatched agent token, or superseded by a later receipt. */
  dropped: number;
}

/** Bound org key metadata (null = unknown / unverified org). */
export interface OrgKeyInfo {
  pubkey: string | null;
  tokens_not_before?: number | null;
  rotated_at?: number | null;
}
export type OrgKeyRecord = string | OrgKeyInfo | null;

/** Bound org public keys (null = unknown / unverified org). Throws on transport errors. */
export type OrgKeyLookup = (orgs: string[]) => Promise<Record<string, OrgKeyRecord>>;

function resolveOrgKey(entry: OrgKeyRecord | undefined): {
  pubkey: string | null;
  tokensNotBefore: number | null;
  rotatedAt: number | null;
} {
  if (typeof entry === "string") return { pubkey: entry, tokensNotBefore: null, rotatedAt: null };
  if (entry && typeof entry === "object") {
    return {
      pubkey: typeof entry.pubkey === "string" ? entry.pubkey : null,
      tokensNotBefore: typeof entry.tokens_not_before === "number" && Number.isFinite(entry.tokens_not_before) ? entry.tokens_not_before : null,
      rotatedAt: typeof entry.rotated_at === "number" && Number.isFinite(entry.rotated_at) ? entry.rotated_at : null,
    };
  }
  return { pubkey: null, tokensNotBefore: null, rotatedAt: null };
}

/**
 * Re-verify every agent signature and agent token, then keep one receipt per (org, claim_id): the latest `at`.
 * `orgKeys` is called once per batch; when it throws, so does this (the caller answers 503 and the room retries).
 * R10: enforces `iat - CLOCK_SKEW_MS <= input.at <= exp + CLOCK_SKEW_MS` and `tokens_not_before`/`rotated_at`
 * when provided, and drops raw token references immediately after verification.
 */
export async function verifyReceiptBatch(batch: ReceiptBatch, now: number, orgKeys: OrgKeyLookup): Promise<VerifiedReceipts> {
  const checked: Array<{ input: ReceiptInput; org: string; iat: number; token: string }> = [];
  let dropped = 0;
  for (const fr of batch.receipts) {
    const r = fr as Partial<ForwardedReceipt> | null;
    const input = r && typeof r === "object" ? receiptInput(r.input, now) : null;
    const tok = r && typeof r === "object" ? peekAgentToken(r.token) : null;
    if (
      !input ||
      typeof r!.org !== "string" ||
      !ORG_ID_RE.test(r!.org) ||
      !isPublicKey(r!.agent_key) ||
      typeof r!.sig !== "string" ||
      !tok?.ok ||
      tok.value.payload.org !== r!.org ||
      tok.value.payload.agent_key !== r!.agent_key ||
      input.at < tok.value.payload.iat - CLOCK_SKEW_MS ||
      input.at > tok.value.payload.exp + CLOCK_SKEW_MS ||
      !(await verifyReceiptSignature(input, r!.sig, r!.agent_key))
    ) {
      dropped++;
      continue;
    }
    checked.push({ input, org: r!.org, iat: tok.value.payload.iat, token: r!.token as string });
  }
  const keys = checked.length ? await orgKeys([...new Set(checked.map((c) => c.org))]) : {};
  const latest = new Map<string, ReceiptRecord>();
  for (const c of checked) {
    const { pubkey, tokensNotBefore, rotatedAt } = resolveOrgKey(keys[c.org]);
    const token = c.token;
    c.token = "";
    if (
      typeof pubkey !== "string" ||
      (tokensNotBefore !== null && c.iat < tokensNotBefore) ||
      (rotatedAt !== null && c.iat < rotatedAt) ||
      !(await verifyAgentToken(token, pubkey, c.iat))
    ) {
      dropped++;
      continue;
    }
    const key = `${c.org}\u0000${c.input.claim_id}`;
    const prev = latest.get(key);
    if (prev) dropped++;
    if (!prev || c.input.at > prev.at) latest.set(key, { ...c.input, org: c.org });
  }
  checked.length = 0;
  return { records: [...latest.values()], dropped };
}

// ---------------------------------------------------------------------------------------------
// Candidate batches (N1)
// ---------------------------------------------------------------------------------------------

const CANDIDATE_BATCH_ID_RE = /^cb_[0-9A-HJKMNP-TV-Z]{26}$/;
const SALT_RE = /^[A-Za-z0-9_-]{22,86}$/;

/** Closed shape of a CandidateBatch; null if anything is malformed (the batch is all-or-nothing: it must match a commitment). */
export function parseCandidateBatch(v: unknown): CandidateBatch | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join(",") !== "batch_id,candidates,claim_id,room,salt") return null;
  if (typeof o.batch_id !== "string" || !CANDIDATE_BATCH_ID_RE.test(o.batch_id)) return null;
  if (!isValidRoomId(o.room)) return null;
  if (typeof o.claim_id !== "string" || !CLAIM_ID_RE.test(o.claim_id)) return null;
  if (typeof o.salt !== "string" || !SALT_RE.test(o.salt)) return null;
  if (!Array.isArray(o.candidates) || o.candidates.length === 0 || o.candidates.length > MAX_PROMOTION_CANDIDATES) return null;
  const candidates: PromotionCandidate[] = [];
  for (const c of o.candidates as unknown[]) {
    if (typeof c !== "object" || c === null) return null;
    const x = c as Record<string, unknown>;
    if (Object.keys(x).sort().join(",") !== "claim_hash,org,staged_claim_id") return null;
    if (typeof x.org !== "string" || !ORG_ID_RE.test(x.org)) return null;
    if (typeof x.staged_claim_id !== "string" || !CLAIM_ID_RE.test(x.staged_claim_id)) return null;
    if (typeof x.claim_hash !== "string" || !HEX64_RE.test(x.claim_hash)) return null;
    candidates.push({ org: x.org, staged_claim_id: x.staged_claim_id, claim_hash: x.claim_hash });
  }
  if (new Set(candidates.map((c) => c.org)).size !== candidates.length) return null;
  return { batch_id: o.batch_id, room: o.room, claim_id: o.claim_id, salt: o.salt, candidates };
}

/** The commitment a batch must match (PromotionRecord.candidates_commitment of its claim). */
export function candidateCommitmentOf(b: CandidateBatch): Promise<string> {
  return candidatesCommitment(b.salt, b.candidates);
}
