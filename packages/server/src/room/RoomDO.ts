/**
 * Room Durable Object (T2). One per room, addressed by idFromName(roomId); the roomId is ctx.id.name.
 * Owns blind staging, online clustering, promotion, receipts/demotion, retirement, presence sockets and
 * the room alarm. See docs/SPEC.md sections 4-6.
 *
 * Design notes (also in the T2 report):
 *  - Blind staging: stage() does the same work for every well-formed claim (validate, dedupe, insert,
 *    mark the cluster dirty, ensure the short alarm) and always answers { accepted: true }. The promotion
 *    check itself runs from the alarm WRITE_FLUSH_INTERVAL_MS later, so neither the response nor its
 *    latency depends on cluster state (no reputation RPC / promotion inside the stage request).
 *  - Cluster assignment (non-transitive version overlap): a claim joins the OLDEST open cluster with the
 *    same clusterKey whose every member's version_range overlaps the claim's range (sameCluster with
 *    all members, i.e. clique rule); otherwise it seeds a new cluster. Membership never changes after
 *    insert. "Open" = not promoted, or promoted and still active/contested; a cluster whose claim went
 *    stale_reverify/retired no longer absorbs claims, so re-convergence after a docs change starts fresh.
 *  - Promotion publishes in two steps: (1) one SQLite transaction inserts `promoted`, reserves the next
 *    digest version, records the op and a `pending` side-effect row; (2) side effects run in seq order:
 *    LOG append (deterministic opId), then digest becomes visible (published_version), cache purge,
 *    event emit, digest_changed push. A crash anywhere is repaired by the alarm re-running `pending`.
 *    digest() serves only active rows that have a log index, at published_version.
 *  - Demotions/retirements change state AND publish a new digest version in one transaction (fail safe: the
 *    claim leaves the digest at once), push claim_state at once, and go through the same pending pipeline for
 *    log/purge/emit. A promotion that becomes visible after a later version was published takes a fresh version.
 *    So a published digest version's content is a pure function of its number (M8).
 *
 * Fix round 1 (docs/REVIEW.md), in this file and policy.ts:
 *  - H1: only orgs with reputation >= COUNTED_SCORE_FLOOR count toward k, vendors and trust clusters.
 *  - M1: one vendor vote per counted org (its earliest claim); contributions = that claim per counted org.
 *  - H3: served section/range/evidence come from one claim per counted org; range = intersection; a tier-2
 *    sandbox pass is bound to the probed range (clusters.sandbox_range).
 *  - H4: stage() drops a claim_id that exists in `promoted`; digest() checks provenance, not ids.
 *  - H6: checkFixForRoom at parse time (parseClaim) and again in the promotion check (policyInput.fix_allowed).
 *  - M5: claim_bytes keeps the exact signed bytes privately; Contribution.claim_hash = SHA-256 of them.
 *  - H5/M6: receipt batches go to the dream worker through receipt_outbox; event/receipt sends that throw stay
 *    queued and are retried with backoff by the pending runner.
 *  - H2/L6: receipt aggregation per policy.aggregateReceipts with weights looked up at evaluation time.
 *  - L1: dirty is cleared before the awaits of a check; L2: section change re-checked inside the promote tx.
 *  - L8: the client kind is derived from the authenticated token's harness (clientKindFor), never from what the
 *    client says; at most socketCapPerOrg open sockets per org.
 *  - L7 (room side): each staged row keeps its token's iat; promotion drops members whose agent is no longer valid
 *    (PrincipalRPC.agentStatus: revoked key, org-level cut-off, key rotation), with lookups cached for one check pass.
 *    Open sockets are closed when their token expires or their agent becomes invalid: checked on the alarm (every
 *    SOCKET_CHECK_INTERVAL_MS while sockets are open, and at the earliest token expiry) and at once when a Principal
 *    DO reports a revocation (recheckSockets).
 *
 * Fix round 2 (docs/REVIEW-2.md), lane B:
 *  - N6: promotion checks look up reputations first and call agentStatus only for members of counted orgs, earliest
 *    per org first, stopping at the first valid one (liveMembers); "nearly ready" needs k counted orgs; the socket
 *    re-check poll is hourly (SOCKET_CHECK_INTERVAL_MS).
 *  - N8: served range = versions covered by >= k counted orgs (policy.coverRanges); a cluster with no such range is
 *    closed (clusters.closed_at) so new claims seed a fresh cluster.
 *  - N3: a fresh DO is not migrated on wake; digest/status/metrics/failureStats answer empty without writing, and the
 *    first write migrates (lazy `sql` accessor).
 *  - N11: a promotion's log event keeps the digest_version reserved at promotion; if a later version was published
 *    first, the claim becomes visible in a fresh version (see runPendingOnce and docs/SPEC.md "Transparency log").
 *
 * Review 3 (docs/REVIEW-3.md), R1: counted orgs sharing a registrable domain (independenceKey) count once toward k and
 * share one socket cap; promotionCandidates takes one org per domain, applies the per-error_sig lottery rule
 * (uncountedLottery), skips min_version fixes, and ignores stagings made after the key was first promoted
 * (promoted_keys, schema version 7). Staging, status, digest and metrics are unchanged and never read promoted_keys.
 */

import { DurableObject } from "cloudflare:workers";
import {
  ALARM_MIN_INTERVAL_MS,
  ED25519_PUBKEY_RE,
  ED25519_SIG_RE,
  HARNESS_RE,
  HEX64_RE,
  INTERNAL_HEADERS,
  MAX_RECEIPTS_PER_BATCH,
  ORG_ID_RE,
  PRESENCE_MIN_INTERVAL_MS,
  RISK_TIER,
  STAGED_TTL_MS,
  VENDOR_RE,
  WRITE_FLUSH_INTERVAL_MS,
  WS_PING_FRAME,
  WS_PONG_FRAME,
  WS_TICKET_RE,
  WS_TICKET_TTL_MS,
  K,
  CANDIDATE_EXCLUDED_KINDS,
  MAX_CANDIDATE_CLUSTER_KEYS,
  MAX_PROMOTION_CANDIDATES,
  MAX_UNCOUNTED_CLUSTER_KEYS,
  independenceKey,
  independentCount,
  candidatesCommitment,
  canonicalClaimJson,
  canonicalFix,
  checkFixForRoom,
  clientKindFor,
  deriveOpId,
  encodeMessage,
  fixClusterKey,
  isOpId,
  isSuccessfulEvidence,
  isValidErrorSigs,
  isValidRoomId,
  newClaimId,
  parseClaim,
  parseClientMessage,
  parseReceiptInput,
  peekAgentToken,
  rangesOverlap,
  sha256Hex,
  toBase64Url,
  ulid,
  type AgentTokenTimes,
  type CandidateBatch,
  type Claim,
  type ClaimStateChange,
  type DemotionReason,
  type Digest,
  type DigestEntry,
  type Evidence,
  type Fix,
  type FixKind,
  type PromotedState,
  type PromotionCandidate,
  type PromotionEvent,
  type PromotionRecord,
  type Receipt,
  type ReceiptBatch,
  type ForwardedReceipt,
  type Reputation,
  type RetirementReason,
  type RiskTier,
  type RoomFailureStat,
  type RoomMetrics,
  type RoomRPC,
  type RoomStatus,
  type ServerMessage,
  type SignedClaim,
  type VerifiedAgent,
  type WsTicketResponse,
} from "@cm/shared";
import type { Env } from "../env";
import { defaultDeps, type RoomDeps } from "./deps";
import {
  aggregateReceipts,
  cheapChecks,
  earliestPerOrg,
  isCountedReputation,
  nextStateFromReceipts,
  readyToPromote,
  representatives,
  validReputation,
  type ClusterPolicyInput,
  type Member,
  type StoredReceipt,
} from "./policy";
import { migrate, schemaState } from "./schema";
import {
  CLOSE_POLICY,
  CLOSE_TOO_BIG,
  MAX_SOCKETS_PER_ORG,
  MAX_STRIKES,
  newAttachment,
  parseClientKind,
  presenceCounts,
  takeToken,
  verifiedAgentFromHeaders,
  type RoomSocketAttachment,
} from "./sockets";

type Row = Record<string, SqlStorageValue>;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Retry delay for a dirty cluster whose check failed (e.g. Principal DO unreachable). */
const DIRTY_RETRY_MS = 60_000;
/** Pending side-effect retry backoff: FLUSH * 2^attempts, capped. */
const PENDING_RETRY_CAP_MS = ALARM_MIN_INTERVAL_MS;
/** Most receipts per forwarded ReceiptBatch (larger flushes are split; the dream worker accepts at most 1000). */
export const MAX_FORWARDED_PER_BATCH = 500;
/** N1: most uncounted orgs examined (agentStatus) per promotion when collecting candidates, earliest first. */
const CANDIDATE_ORGS_EXAMINED = 32;
/** N1: most agentStatus lookups per candidate org (its earliest members first). */
const CANDIDATE_STATUS_CHECKS_PER_ORG = 3;
/** R1: most reputation lookups for the per-error_sig lottery rule (uncountedLottery); more orgs fails closed. */
const LOTTERY_REPUTATION_LOOKUPS = 32;
/** R5: cap reputation and agentStatus lookups per reaggregate pass. */
export const MAX_REAGGREGATE_REP_LOOKUPS = 128;
export const MAX_REAGGREGATE_STATUS_LOOKUPS = 128;
/** R11: dead-letter receipt_outbox / permanent emit errors after bounded attempts. */
export const MAX_OUTBOX_PERMANENT_ATTEMPTS = 3;
export const MAX_OUTBOX_ATTEMPTS = 96;
/**
 * Open sockets are re-checked against their Principal DO (agentStatus) at most this often from the alarm. Hourly (N6):
 * revocations and rotations reach the room at once through the Principal DO push (recheckSockets), and expiry is
 * enforced by an alarm at the earliest token exp (tokens live at most 24 h); this poll is only a backstop for a lost push.
 */
export const SOCKET_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** N7: a receipt as persisted in receipt_inbox: plus the iat of its token (0 = none) and the token to forward. */
type InboxReceipt = Receipt & { token_iat?: number; token?: string };

/** A counted member plus the iat of the token that staged it (0 for rows staged before schema version 4). */
type RoomMember = Member & { token_iat: number; error_sig: string };

interface ClusterRow extends Row {
  cluster_id: string;
  cluster_key: string;
  kind: string;
  risk_tier: number;
  sandbox_passed: number;
  dirty: number;
  promoted_claim_id: string | null;
  created_at: number;
  sandbox_checked_at: number | null;
  probe_range: string | null;
  sandbox_range: string | null;
  /** N8: set when the cluster was closed for want of an acceptable range (schema version 5). */
  closed_at: number | null;
}

interface StagedRow extends Row {
  claim_id: string;
  error_sig: string;
  section_hash: string;
  version_range: string;
  kind: string;
  fix_json: string;
  evidence_json: string;
  source_ref: string | null;
  principal: string;
  model_vendor: string;
  harness: string;
  agent_key: string;
  cluster_id: string;
  created_at: number;
  sig: string;
  token_iat: number | null;
}

interface PromotedRow extends Row {
  claim_id: string;
  cluster_id: string;
  error_sig: string;
  section_hash: string;
  version_range: string;
  kind: string;
  fix_json: string;
  evidence_json: string;
  source_ref: string | null;
  risk_tier: number;
  state: string;
  principals: number;
  vendors: number;
  promoted_at: number;
  log_index: number | null;
  digest_version: number;
  updated_at: number;
}

interface PendingRow extends Row {
  seq: number;
  event_id: string;
  claim_id: string;
  digest_version: number;
  event_json: string;
  log_op_id: string;
  log_index: number | null;
  purged: number;
  emitted: number;
  attempts: number;
}

type TransitionTo = ClaimStateChange;
interface TransitionPlan {
  claim_id: string;
  /** Required current state (null = any state from which `to` is allowed). */
  from: PromotedState | null;
  to: TransitionTo;
  reason: DemotionReason | RetirementReason;
  event_id: string;
  log_op_id: string;
}

/** The authenticated identity behind an accepted upgrade. */
interface BoundSocket {
  org: string;
  agent_key: string;
  harness: string;
  /** Token iat / exp (ms). */
  iat: number;
  exp: number;
}

function isPermanentDeliveryError(e: unknown): { permanent: boolean; status: number } {
  if (typeof e !== "object" || e === null) return { permanent: false, status: 0 };
  const obj = e as { name?: unknown; permanent?: unknown; status?: unknown };
  const status = typeof obj.status === "number" ? obj.status : 0;
  const permanent = obj.permanent === true || status === 400 || status === 422;
  return { permanent, status };
}

/** agentStatus cache key of a receipt's agent (org | agent_key | token iat), as agentValid keys it. */
function receiptAgentKey(org: string, agentKey: string, iat: number): string {
  return org + "|" + agentKey + "|" + iat;
}

function allowedTransition(from: PromotedState, to: TransitionTo): boolean {
  switch (to) {
    case "contested":
      return from === "active";
    case "stale_reverify":
      return from === "active" || from === "contested";
    case "retired":
      return from !== "retired";
  }
}

export class RoomDO extends DurableObject<Env> implements RoomRPC {
  /** Outbound dependencies; replaceable in tests. Instance field, so not part of the RPC surface. */
  deps: RoomDeps;

  private readonly storageSql: SqlStorage;
  /**
   * N3 / M4: true while this DO has no schema at all (never written). Read RPCs (digest, status, metrics, failureStats)
   * then answer a constant empty result without touching storage; the first other use of `sql` migrates.
   */
  private fresh = false;
  /** Agent keys seen via websocket hello since the last flush (presence-grade data: memory is fine). */
  private seenBuf = new Map<string, number>();
  private pendingChain: Promise<boolean> = Promise.resolve(true);
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPresence: string | null = null;
  /** Set by checkDirty: clusters that pass the cheap checks but not reputation/diversity yet. */
  private nearReady = 0;
  /** True while alarm() runs; see alarm(). */
  private inAlarm = false;
  /** Exposure invariant counters since this object started (see digest()). */
  private digestsBuilt = 0;
  private entriesChecked = 0;
  private wantAlarm = Number.POSITIVE_INFINITY;
  /** Per-org open-socket cap (L8). Instance field so tests can lower it; not part of the RPC surface. */
  socketCapPerOrg = MAX_SOCKETS_PER_ORG;
  /** agentStatus lookups of the current check pass (L7), keyed org|agent_key|iat; null outside a pass. */
  private statusCache: Map<string, Promise<boolean>> | null = null;
  /** N6: set by promote(): the last checked cluster had >= k counted orgs (so it is "nearly ready" if it did not promote). */
  private lastCheckNear = false;
  /** Last full socket re-check (memory only: a wake after hibernation just checks again). */
  private lastSocketCheck = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.storageSql = ctx.storage.sql;
    this.deps = defaultDeps(env);
    void ctx.blockConcurrencyWhile(async () => {
      // N3: a fresh DO is not migrated on wake (a read must not create schema); an existing older schema is upgraded.
      const st = schemaState(this.storageSql);
      if (st === "fresh") this.fresh = true;
      else if (st === "stale") migrate(this.storageSql);
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(WS_PING_FRAME, WS_PONG_FRAME));
  }

  // -------------------------------------------------------------------------------------------
  // SQL helpers
  // -------------------------------------------------------------------------------------------

  /**
   * R14: Explicit schema initialization, called outside transactionSync on write paths.
   */
  private ensureSchema(): void {
    if (!this.fresh) return;
    migrate(this.storageSql);
    this.fresh = false;
  }

  /**
   * Every storage access goes through here. Read RPCs check `fresh` first and never get here while the DO has no schema (N3).
   */
  private get sql(): SqlStorage {
    this.ensureSchema();
    return this.storageSql;
  }

  private rows<T extends Row>(q: string, ...b: SqlStorageValue[]): T[] {
    return this.sql.exec<T>(q, ...b).toArray();
  }
  private first<T extends Row>(q: string, ...b: SqlStorageValue[]): T | undefined {
    return this.rows<T>(q, ...b)[0];
  }
  private getMeta(k: string): string | null {
    return this.first<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, k)?.v ?? null;
  }
  private setMeta(k: string, v: string | number): void {
    this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, String(v));
  }
  private delMeta(k: string): void {
    this.sql.exec(`DELETE FROM meta WHERE k = ?`, k);
  }
  private metaNum(k: string): number {
    const v = this.getMeta(k);
    return v === null ? 0 : Number(v);
  }
  private opResult(opId: string): { found: boolean; result: string | null } {
    const r = this.first<{ result: string | null }>(`SELECT result FROM ops WHERE op_id = ?`, opId);
    return r ? { found: true, result: r.result } : { found: false, result: null };
  }
  private recordOp(opId: string, kind: string, result: string | null, now: number): void {
    this.sql.exec(`INSERT OR IGNORE INTO ops (op_id, kind, result, at) VALUES (?, ?, ?, ?)`, opId, kind, result, now);
  }
  private bumpDigestVersion(): number {
    const v = this.metaNum("digest_version") + 1;
    this.setMeta("digest_version", v);
    return v;
  }

  // -------------------------------------------------------------------------------------------
  // Room id
  // -------------------------------------------------------------------------------------------

  /**
   * The roomId is ctx.id.name (works on Cloudflare, workerd and the vitest pool). Fallback if a runtime
   * ever lacks it: a roomId learnt from init() / x-cm-room / claim.room, accepted only if
   * idFromName(candidate) equals this object's id, then persisted in meta.
   */
  private roomIdOrNull(candidate?: unknown): string | null {
    const name = this.ctx.id.name;
    if (name) return name;
    this.ensureSchema();
    const m = this.getMeta("room_id");
    if (m) return m;
    if (isValidRoomId(candidate) && this.env.ROOM.idFromName(candidate).equals(this.ctx.id)) {
      this.setMeta("room_id", candidate);
      return candidate;
    }
    return null;
  }
  /** N3 / R14: the roomId for a read answered without storage (must NEVER touch SQL). */
  private freshRoomId(): string {
    return this.ctx.id.name ?? "(unknown)";
  }
  private roomId(): string {
    const r = this.roomIdOrNull();
    if (!r) throw new Error("room: roomId unknown (ctx.id.name missing and init() not called)");
    return r;
  }

  /** [ext] Fallback binding of the roomId (see roomIdOrNull). True if the room's id is `roomId`. */
  async init(roomId: string): Promise<boolean> {
    this.ensureSchema();
    return this.roomIdOrNull(roomId) === roomId;
  }

  // -------------------------------------------------------------------------------------------
  // Alarm scheduling (one alarm per DO; jobs keep their own due times)
  // -------------------------------------------------------------------------------------------

  private async ensureAlarm(at: number): Promise<void> {
    if (this.inAlarm) {
      this.wantAlarm = Math.min(this.wantAlarm, at);
      return;
    }
    // Only an earlier time is written (N6: a setAlarm is a storage write; never re-write an unchanged or later time).
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
  }

  // -------------------------------------------------------------------------------------------
  // RoomRPC: stage
  // -------------------------------------------------------------------------------------------

  async stage(c: SignedClaim, opId: string): Promise<{ accepted: boolean }> {
    const now = Date.now();
    if (!isOpId(opId) || typeof c !== "object" || c === null) return { accepted: false };
    const room = this.roomIdOrNull((c.claim as { room?: unknown } | undefined)?.room);
    if (!room) return { accepted: false };
    const parsed = parseClaim(c.claim, { room });
    if (!parsed.ok) return { accepted: false };
    const a = c.agent;
    if (
      typeof a !== "object" ||
      a === null ||
      typeof a.org !== "string" ||
      !ORG_ID_RE.test(a.org) ||
      typeof a.vendor !== "string" ||
      !VENDOR_RE.test(a.vendor) ||
      typeof a.harness !== "string" ||
      !HARNESS_RE.test(a.harness) ||
      typeof c.agent_key !== "string" ||
      !ED25519_PUBKEY_RE.test(c.agent_key) ||
      typeof c.sig !== "string" ||
      !ED25519_SIG_RE.test(c.sig)
    )
      return { accepted: false };
    // L7: keep the iat of the (gateway-verified) token, so promotion can drop claims of agents revoked later. The token
    // must name the same org and agent key as the submission.
    const tok = typeof c.token === "string" ? peekAgentToken(c.token) : null;
    if (!tok?.ok || tok.value.payload.org !== a.org || tok.value.payload.agent_key !== c.agent_key) return { accepted: false };
    const tokenIat = tok.value.payload.iat;
    const claim = parsed.value;
    // M5: the exact signed bytes and their hash, kept privately for every staged claim (same work for every claim).
    const bytes = canonicalClaimJson(claim);
    const [claimHash, clusterKeyVal] = await Promise.all([
      sha256Hex(bytes),
      fixClusterKey(claim.kind, claim.fix),
    ]);
    // R14: migrate outside transactionSync so DDL never shares a caller rollback boundary.
    this.ensureSchema();

    this.ctx.storage.transactionSync(() => {
      if (this.opResult(opId).found) return;
      this.recordOp(opId, "stage", null, now);
      if (this.first(`SELECT 1 AS x FROM staged WHERE claim_id = ?`, claim.claim_id)) return;
      // H4: a claim_id that names a promoted claim is silently dropped (same 202 answer, so nothing leaks): staged
      // rows must never share an id with served rows.
      if (this.first(`SELECT 1 AS x FROM promoted WHERE claim_id = ?`, claim.claim_id)) return;
      const clusterId = this.assignCluster(claim, clusterKeyVal, now);
      this.sql.exec(
        `INSERT INTO staged (claim_id, error_sig, section_hash, version_range, kind, fix_json, evidence_json,
           source_ref, principal, model_vendor, harness, agent_key, cluster_id, created_at, sig, token_iat)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        claim.claim_id,
        claim.error_sig,
        claim.section_hash,
        claim.version_range,
        claim.kind,
        JSON.stringify(claim.fix),
        JSON.stringify({
          before_status: claim.evidence.before_status,
          after_status: claim.evidence.after_status,
          ...(claim.evidence.before_exit_code !== undefined ? { before_exit_code: claim.evidence.before_exit_code } : {}),
          ...(claim.evidence.after_exit_code !== undefined ? { after_exit_code: claim.evidence.after_exit_code } : {}),
        }),
        claim.source_ref ?? null,
        a.org,
        a.vendor,
        a.harness,
        c.agent_key,
        clusterId,
        now,
        c.sig,
        tokenIat,
      );
      this.sql.exec(
        `INSERT OR IGNORE INTO claim_bytes (claim_id, bytes, claim_hash) VALUES (?, ?, ?)`,
        claim.claim_id,
        bytes,
        claimHash,
      );
      this.sql.exec(`UPDATE clusters SET dirty = 1 WHERE cluster_id = ?`, clusterId);
      this.sql.exec(
        `INSERT INTO sections (section_hash, first_seen, last_seen) VALUES (?, ?, ?)
         ON CONFLICT(section_hash) DO UPDATE SET last_seen = excluded.last_seen`,
        claim.section_hash,
        now,
        now,
      );
      if (this.getMeta("dream_due") === null) this.setMeta("dream_due", now + ALARM_MIN_INTERVAL_MS);
    });
    // Same alarm call whatever the cluster state: the promotion check runs from the alarm.
    await this.ensureAlarm(now + WRITE_FLUSH_INTERVAL_MS);
    return { accepted: true };
  }

  /**
   * Clique rule (see file header): the oldest open cluster with the same fixClusterKey(kind, fix) whose every member
   * range overlaps the new claim's range; else a new cluster. Runs inside the stage transaction.
   */
  private assignCluster(claim: Claim, key: string, now: number): string {
    const candidates = this.rows<{ cluster_id: string }>(
      `SELECT c.cluster_id FROM clusters c LEFT JOIN promoted p ON p.claim_id = c.promoted_claim_id
       WHERE c.cluster_key = ? AND c.closed_at IS NULL AND (c.promoted_claim_id IS NULL OR p.state IN ('active','contested'))
       ORDER BY c.created_at, c.cluster_id`,
      key,
    );
    for (const { cluster_id } of candidates) {
      // Failed-evidence rows are excluded from the cluster entirely (decision 8a): they neither count
      // nor constrain which claims may join, so a griefer cannot split a cluster with a failed claim.
      const ranges = this.rows<{ version_range: string; evidence_json: string }>(
        `SELECT DISTINCT version_range, evidence_json FROM staged WHERE cluster_id = ?`,
        cluster_id,
      ).filter((r) => isSuccessfulEvidence(JSON.parse(r.evidence_json) as Evidence));
      if (ranges.every((r) => rangesOverlap(r.version_range, claim.version_range))) return cluster_id;
    }
    const id = "cls_" + ulid(now);
    this.sql.exec(
      `INSERT INTO clusters (cluster_id, cluster_key, kind, risk_tier, sandbox_passed, dirty, promoted_claim_id, created_at)
       VALUES (?, ?, ?, ?, 0, 1, NULL, ?)`,
      id,
      key,
      claim.kind,
      RISK_TIER[claim.kind],
      now,
    );
    return id;
  }

  // -------------------------------------------------------------------------------------------
  // Promotion
  // -------------------------------------------------------------------------------------------

  /**
   * The cluster's COUNTED members: staged rows whose own evidence shows the fix worked. A staged claim with
   * unsuccessful evidence is excluded from its cluster entirely (decision 8a): it never counts toward k,
   * vendors or trust clusters, never vetoes, and never appears in contributions. Rule 5 still holds: only
   * claims with observed success can contribute.
   */
  private members(clusterId: string): RoomMember[] {
    return this.rows<StagedRow>(`SELECT * FROM staged WHERE cluster_id = ? ORDER BY created_at, claim_id`, clusterId)
      .filter((r) => isSuccessfulEvidence(JSON.parse(r.evidence_json) as Evidence))
      .map((r) => ({
      token_iat: r.token_iat ?? 0,
      claim_id: r.claim_id,
      error_sig: r.error_sig,
      principal: r.principal,
      model_vendor: r.model_vendor,
      harness: r.harness,
      agent_key: r.agent_key,
      sig: r.sig,
      evidence: JSON.parse(r.evidence_json) as Evidence,
      section_hash: r.section_hash,
      version_range: r.version_range,
      source_ref: r.source_ref,
      created_at: r.created_at,
      }));
  }

  /**
   * L7: is the agent behind a staged claim / socket still valid (PrincipalRPC.agentStatus)? Cached for the current check
   * pass (statusCache). A failed lookup counts as invalid (fail closed): it can only shrink a cluster, never grow it.
   */
  private agentValid(org: string, agentKey: string, iat: number, cache: Map<string, Promise<boolean>>): Promise<boolean> {
    const k = org + "|" + agentKey + "|" + iat;
    let p = cache.get(k);
    if (!p) {
      p = this.deps.agentStatus(org, agentKey, iat).then(
        (r) => r?.valid === true,
        () => false,
      );
      cache.set(k, p);
    }
    return p;
  }

  /**
   * The members that can count (L7 + N6): for each COUNTED org (reputation >= floor, looked up first), its earliest member
   * whose agent is still valid. Each org's members are checked in order and the lookups stop at the first valid one, so
   * agentStatus is called about once per counted org, never for orgs that cannot count (a Sybil org staging under many
   * fresh agent keys costs one reputation lookup, not one RPC per key). Only the earliest valid member of an org matters
   * to the policy (vendor vote, representative fields, contribution: earliestPerOrg), so dropping the rest changes
   * nothing. Input order is kept.
   */
  private async liveMembers(
    members: readonly RoomMember[],
    reps: ReadonlyMap<string, Reputation>,
    cache: Map<string, Promise<boolean>>,
  ): Promise<RoomMember[]> {
    const byOrg = new Map<string, RoomMember[]>();
    for (const m of members) {
      if (!isCountedReputation(reps.get(m.principal))) continue;
      const l = byOrg.get(m.principal);
      if (l) l.push(m);
      else byOrg.set(m.principal, [m]);
    }
    const keep = new Set<RoomMember>();
    await Promise.all(
      [...byOrg.values()].map(async (list) => {
        for (const m of list)
          if (await this.agentValid(m.principal, m.agent_key, m.token_iat, cache)) {
            keep.add(m);
            return;
          }
      }),
    );
    return members.filter((m) => keep.has(m));
  }

  private cluster(clusterId: string): ClusterRow | undefined {
    return this.first<ClusterRow>(`SELECT * FROM clusters WHERE cluster_id = ?`, clusterId);
  }

  /**
   * N8: a cluster with no acceptable served range is closed. It keeps its staged rows (audit, TTL expiry) but no longer
   * absorbs claims (assignCluster) or gets promotion checks, so later claims seed a fresh cluster.
   */
  private closeCluster(clusterId: string): void {
    this.sql.exec(
      `UPDATE clusters SET closed_at = ?, dirty = 0 WHERE cluster_id = ? AND promoted_claim_id IS NULL AND closed_at IS NULL`,
      Date.now(),
      clusterId,
    );
  }

  /** Reputation of each org; orgs whose lookup failed or returned malformed data are absent. */
  private async reputations(orgs: readonly string[]): Promise<Map<string, Reputation>> {
    const out = new Map<string, Reputation>();
    const res = await Promise.allSettled(orgs.map((o) => this.deps.reputation(o)));
    res.forEach((r, i) => {
      if (r.status === "fulfilled" && validReputation(r.value)) out.set(orgs[i]!, { score: r.value.score, cluster: r.value.cluster });
    });
    return out;
  }

  /** The cluster's seed row (oldest successful member): its kind / fix are the cluster's canonical fix. */
  private seedRow(members: readonly Member[]): StagedRow | undefined {
    return members[0] ? this.first<StagedRow>(`SELECT * FROM staged WHERE claim_id = ?`, members[0].claim_id) : undefined;
  }

  /** Policy input for a cluster. fix_allowed re-checks the room-bound fix rule (H6) as defence in depth. */
  private policyInput(cl: ClusterRow, members: readonly Member[], asIfSandboxPassed = false): ClusterPolicyInput {
    const seed = this.seedRow(members);
    const room = this.roomIdOrNull();
    const fixAllowed = !!seed && !!room && checkFixForRoom(seed.kind, JSON.parse(seed.fix_json), room).ok;
    return {
      risk_tier: cl.risk_tier as RiskTier,
      sandbox_passed: asIfSandboxPassed || cl.sandbox_passed === 1,
      fix_allowed: fixAllowed,
    };
  }

  /** Called by the room itself (alarm) when a cluster may be ready. Null if not (or no longer) promotable. */
  async promote(clusterId: string, opId: string): Promise<PromotionEvent | null> {
    if (!isOpId(opId) || typeof clusterId !== "string") return null;
    this.ensureSchema();
    const prior = this.opResult(opId);
    if (prior.found) return prior.result ? (JSON.parse(prior.result) as PromotionEvent) : null;
    const cl = this.cluster(clusterId);
    if (!cl || cl.promoted_claim_id !== null) return null;
    if (cl.closed_at !== null) return null;
    const all = this.members(clusterId);
    const cheapAll = cheapChecks(this.policyInput(cl, all), all);
    if (!cheapAll.ok) return null;
    // N6: reputations first (one lookup per org), so agentStatus runs only for members of counted orgs.
    const reps = await this.reputations(cheapAll.orgs);
    // R1: counted orgs sharing a registrable domain count once toward k.
    const counted = independentCount(cheapAll.orgs.filter((o) => isCountedReputation(reps.get(o))));
    this.lastCheckNear = counted >= K[cl.risk_tier as RiskTier];
    if (!this.lastCheckNear) return null;
    // L7: drop members whose agent was revoked, cut off or rotated out since staging, then check again.
    const members = await this.liveMembers(all, reps, this.statusCache ?? new Map());
    const policyIn = this.policyInput(cl, members);
    const cheap = cheapChecks(policyIn, members);
    if (!cheap.ok) return null;
    const ready = readyToPromote(policyIn, members, reps);
    if (!ready.ready) return null;

    // H3: served fields come from one claim per COUNTED org (never raw rows, never uncounted orgs).
    const rep = representatives(ready, K[cl.risk_tier as RiskTier]);
    if (!rep) {
      // R6: do NOT closeCluster on null coverage before TTL so a 4th honest org can rescue the cluster.
      return null;
    }
    // H3: a tier-2 sandbox pass holds only for the exact range that was probed.
    if (cl.risk_tier === 2 && cl.sandbox_range !== rep.version_range) {
      this.sql.exec(`UPDATE clusters SET sandbox_passed = 0, sandbox_range = NULL WHERE cluster_id = ?`, clusterId);
      return null;
    }
    const sectionHash = rep.section_hash;
    if (this.sectionChanged(sectionHash)) return null;
    const seed = this.seedRow(members)!;
    const kind = seed.kind as FixKind;
    const fix = canonicalFix(kind, JSON.parse(seed.fix_json) as never) as Fix;
    const contributors = earliestPerOrg(ready.members);
    const hashes = new Map(
      this.rows<{ claim_id: string; claim_hash: string }>(
        `SELECT claim_id, claim_hash FROM claim_bytes WHERE claim_id IN (${contributors.map(() => "?").join(",")})`,
        ...contributors.map((m) => m.claim_id),
      ).map((r) => [r.claim_id, r.claim_hash]),
    );
    // Every contribution must be auditable (M5): no stored bytes, no promotion.
    if (contributors.some((m) => !hashes.has(m.claim_id))) return null;

    const room = this.roomId();
    const now = Date.now();
    const claimId = newClaimId(now);
    const eventId = "evt_" + ulid(now);
    const logOpId = await deriveOpId("log", room, eventId);
    const primaryErrorSig = rep.error_sig ?? seed.error_sig;
    const errorSigs = rep.error_sigs && rep.error_sigs.length > 0 ? rep.error_sigs : [primaryErrorSig];
    // N1: private promotion candidates (live, uncounted orgs that staged the fix before promotion) and the salted
    // commitment the event carries instead of the list. Recorded in the promote transaction below.
    const candidates = await this.promotionCandidates(
      { errorSig: primaryErrorSig, errorSigs, clusterKey: cl.cluster_key, kind },
      all,
      new Set(ready.orgs),
      reps,
      this.statusCache ?? new Map(),
    );
    const candSalt = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const candCommitment = await candidatesCommitment(candSalt, candidates);
    const candBatchId = "cb_" + ulid(now);

    const event = this.ctx.storage.transactionSync((): PromotionRecord | null => {
      const again = this.opResult(opId);
      if (again.found) return again.result ? (JSON.parse(again.result) as PromotionRecord) : null;
      const cur = this.cluster(clusterId);
      if (!cur || cur.promoted_claim_id !== null) return null;
      // L2: a retireBySection that ran during the awaits above must win.
      if (this.sectionChanged(sectionHash)) return null;
      if (cur.risk_tier === 2 && (cur.sandbox_passed !== 1 || cur.sandbox_range !== rep.version_range)) return null;
      const version = this.bumpDigestVersion();
      const ev = {
        event_id: eventId,
        room,
        claim_id: claimId,
        cluster_id: clusterId,
        at: now,
        digest_version: version,
        type: "promotion",
        error_sig: primaryErrorSig,
        error_sigs: errorSigs,
        section_hash: sectionHash,
        version_range: rep.version_range,
        risk_tier: cl.risk_tier as 1 | 2,
        principals: ready.orgs,
        vendors: ready.vendors,
        trust_clusters: ready.trust_clusters,
        contributions: contributors.map((m) => ({
          org: m.principal,
          vendor: m.model_vendor,
          harness: m.harness,
          agent_key: m.agent_key,
          staged_claim_id: m.claim_id,
          sig: m.sig,
          claim_hash: hashes.get(m.claim_id)!,
        })),
        candidates_commitment: candCommitment,
        kind,
        fix,
      } as PromotionRecord;
      this.sql.exec(
        `INSERT INTO promoted (claim_id, cluster_id, error_sig, section_hash, version_range, kind, fix_json,
           evidence_json, source_ref, risk_tier, state, principals, vendors, promoted_at, log_index, digest_version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, ?, ?)`,
        claimId,
        clusterId,
        primaryErrorSig,
        sectionHash,
        rep.version_range,
        kind,
        JSON.stringify(fix),
        JSON.stringify(rep.evidence),
        rep.source_ref ?? null,
        cl.risk_tier,
        ready.orgs.length,
        ready.vendors.length,
        now,
        version,
        now,
      );
      this.sql.exec(
        `INSERT OR REPLACE INTO promoted_error_sigs (claim_id, error_sigs_json) VALUES (?, ?)`,
        claimId,
        JSON.stringify(errorSigs),
      );
      this.sql.exec(`UPDATE clusters SET promoted_claim_id = ?, dirty = 0 WHERE cluster_id = ?`, claimId, clusterId);
      // R1: the key is public from now on; later stagings of it are never candidates (promotionCandidates).
      this.sql.exec(`INSERT OR IGNORE INTO promoted_keys (cluster_key, first_promoted_at) VALUES (?, ?)`, cur.cluster_key, now);
      this.recordCandidatesTx(room, claimId, candidates, candSalt, candCommitment, candBatchId, now);
      this.insertPending(ev, logOpId, now);
      this.recordOp(opId, "promote", JSON.stringify(ev), now);
      return ev;
    });
    if (event) await this.afterSideEffectsQueued();
    return event;
  }

  /**
   * N1: the cluster's promotion candidates: orgs with a successful member in the cluster that are not counted, each with
   * its earliest member whose agent is still valid (agentStatus; liveMembers checks counted orgs only, N6). Orgs are
   * taken earliest staged first. An org that staged more than MAX_CANDIDATE_CLUSTER_KEYS distinct clusterKeys for this
   * error_sig in the room is excluded (lottery tickets), checked in SQL before any RPC, and so is a claim without stored
   * bytes. At most MAX_PROMOTION_CANDIDATES. RPCs are bounded: at most CANDIDATE_STATUS_CHECKS_PER_ORG agentStatus
   * calls per org and CANDIDATE_ORGS_EXAMINED orgs examined. Never served or counted.
   *
   * R1 (review 3) on top:
   *  - enumerable fix kinds (CANDIDATE_EXCLUDED_KINDS: min_version) have no candidates;
   *  - lottery per error_sig: if the room's uncounted orgs together staged more than MAX_UNCOUNTED_CLUSTER_KEYS distinct
   *    clusterKeys for the error_sig, there are no candidates (uncountedLottery);
   *  - one candidate per independence key (registrable domain): only the earliest-staging org of each key is considered,
   *    and an org sharing a key with a counted org of this promotion is not considered at all;
   *  - a member staged at or after its clusterKey was first promoted (promoted_keys) is ignored: the fix was public.
   * The list returned is exactly what recordCandidatesTx stores and the commitment covers.
   */
  private async promotionCandidates(
    target: { errorSig: string; errorSigs: readonly string[]; clusterKey: string; kind: string },
    all: readonly RoomMember[],
    counted: ReadonlySet<string>,
    reps: ReadonlyMap<string, Reputation>,
    cache: Map<string, Promise<boolean>>,
  ): Promise<PromotionCandidate[]> {
    if (CANDIDATE_EXCLUDED_KINDS.includes(target.kind)) return [];
    const publicSince =
      this.first<{ t: number }>(`SELECT first_promoted_at AS t FROM promoted_keys WHERE cluster_key = ?`, target.clusterKey)?.t ??
      Number.POSITIVE_INFINITY;
    if (await this.uncountedLottery(target.errorSigs, counted, reps)) return [];
    const countedKeys = new Set([...counted].map(independenceKey));
    const byOrg = new Map<string, RoomMember[]>();
    for (const m of [...all].sort((a, b) => a.created_at - b.created_at || (a.claim_id < b.claim_id ? -1 : 1))) {
      if (counted.has(m.principal) || m.created_at >= publicSince) continue;
      const l = byOrg.get(m.principal);
      if (l) l.push(m);
      else byOrg.set(m.principal, [m]);
    }
    const out: PromotionCandidate[] = [];
    const seenKeys = new Set<string>();
    let examined = 0;
    for (const [org, list] of byOrg) {
      if (out.length >= MAX_PROMOTION_CANDIDATES || examined >= CANDIDATE_ORGS_EXAMINED) break;
      // R1: the earliest-staging org of a registrable domain takes the domain's only chance; siblings never do.
      const ik = independenceKey(org);
      if (countedKeys.has(ik) || seenKeys.has(ik)) continue;
      seenKeys.add(ik);
      const orgSigs = [...new Set([target.errorSig, ...list.map((m) => m.error_sig)])];
      let lotteryOrg = false;
      for (const esig of orgSigs) {
        const keys =
          this.first<{ n: number }>(
            `SELECT COUNT(DISTINCT c.cluster_key) AS n FROM staged s JOIN clusters c ON c.cluster_id = s.cluster_id
             WHERE s.error_sig = ? AND s.principal = ?`,
            esig,
            org,
          )?.n ?? 0;
        if (keys > MAX_CANDIDATE_CLUSTER_KEYS) {
          lotteryOrg = true;
          break;
        }
      }
      if (lotteryOrg) continue;
      examined++;
      let pick: RoomMember | undefined;
      for (const m of list.slice(0, CANDIDATE_STATUS_CHECKS_PER_ORG))
        if (await this.agentValid(m.principal, m.agent_key, m.token_iat, cache)) {
          pick = m;
          break;
        }
      if (!pick) continue;
      const h = this.first<{ claim_hash: string }>(`SELECT claim_hash FROM claim_bytes WHERE claim_id = ?`, pick.claim_id);
      if (!h) continue;
      out.push({ org, staged_claim_id: pick.claim_id, claim_hash: h.claim_hash });
    }
    return out;
  }

  /**
   * R1, lottery rule per error_sig: true when the room's UNCOUNTED orgs (reputation below COUNTED_SCORE_FLOOR or
   * unknown), together, staged more than MAX_UNCOUNTED_CLUSTER_KEYS distinct clusterKeys for any `errorSig` in the
   * cluster (every staged row counts, whatever its evidence). The orgs counted in this promotion are known to count;
   * the reputation of any other org is taken from `reps` or looked up (at most LOTTERY_REPUTATION_LOOKUPS orgs; past
   * that, fail closed: true). SQL first, so the common case (few keys) costs no RPC.
   */
  private async uncountedLottery(
    errorSigs: readonly string[],
    counted: ReadonlySet<string>,
    reps: ReadonlyMap<string, Reputation>,
  ): Promise<boolean> {
    if (errorSigs.length === 0) return false;
    const lookedCache = new Map<string, Reputation>();
    let lookupsUsed = 0;
    for (const errorSig of errorSigs) {
      const rows = this.rows<{ principal: string; cluster_key: string }>(
        `SELECT DISTINCT s.principal AS principal, c.cluster_key AS cluster_key FROM staged s
         JOIN clusters c ON c.cluster_id = s.cluster_id WHERE s.error_sig = ?`,
        errorSig,
      ).filter((r) => !counted.has(r.principal));
      const keysOf = (orgs: ReadonlySet<string>): number =>
        new Set(rows.filter((r) => orgs.has(r.principal)).map((r) => r.cluster_key)).size;
      const others = new Set(rows.map((r) => r.principal));
      if (keysOf(others) <= MAX_UNCOUNTED_CLUSTER_KEYS) continue;
      const unknown = [...others].filter((o) => !reps.has(o) && !lookedCache.has(o));
      if (lookupsUsed + unknown.length > LOTTERY_REPUTATION_LOOKUPS) return true;
      if (unknown.length > 0) {
        lookupsUsed += unknown.length;
        for (const [o, r] of await this.reputations(unknown)) lookedCache.set(o, r);
      }
      const uncounted = new Set([...others].filter((o) => !isCountedReputation(reps.get(o) ?? lookedCache.get(o))));
      if (keysOf(uncounted) > MAX_UNCOUNTED_CLUSTER_KEYS) return true;
    }
    return false;
  }

  /** N1: persist the private candidate list + commitment and queue its forward to the dream worker. Inside a tx. */
  private recordCandidatesTx(
    room: string,
    claimId: string,
    candidates: readonly PromotionCandidate[],
    salt: string,
    commitment: string,
    batchId: string,
    now: number,
  ): void {
    this.sql.exec(`INSERT OR IGNORE INTO candidate_commitments (claim_id, salt, commitment) VALUES (?, ?, ?)`, claimId, salt, commitment);
    for (const c of candidates)
      this.sql.exec(
        `INSERT OR IGNORE INTO promotion_candidates (claim_id, org, staged_claim_id, claim_hash, created_at) VALUES (?, ?, ?, ?, ?)`,
        claimId,
        c.org,
        c.staged_claim_id,
        c.claim_hash,
        now,
      );
    if (candidates.length === 0) return;
    const batch: CandidateBatch = { batch_id: batchId, room, claim_id: claimId, salt, candidates: [...candidates] };
    this.sql.exec(`INSERT INTO receipt_outbox (batch_id, batch_json, created_at) VALUES (?, ?, ?)`, batchId, JSON.stringify(batch), now);
  }

  private sectionChanged(sectionHash: string): boolean {
    return !!this.first(`SELECT 1 AS x FROM sections WHERE section_hash = ? AND changed_at IS NOT NULL`, sectionHash);
  }

  private insertPending(ev: PromotionEvent, logOpId: string, now: number): void {
    this.sql.exec(
      `INSERT INTO pending (event_id, claim_id, digest_version, event_json, log_op_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ev.event_id,
      ev.claim_id,
      ev.digest_version,
      JSON.stringify(ev),
      logOpId,
      now,
    );
  }

  /** Run pending side effects now; if anything is left, make sure the alarm retries it. */
  private async afterSideEffectsQueued(): Promise<void> {
    const done = await this.runPending();
    if (!done) await this.ensureAlarm(Date.now() + this.pendingBackoff());
  }

  private pendingBackoff(): number {
    const a =
      this.first<{ a: number | null }>(
        `SELECT MIN(a) AS a FROM (SELECT MIN(attempts) AS a FROM pending UNION ALL SELECT MIN(attempts) AS a FROM receipt_outbox)`,
      )?.a ?? 0;
    return Math.min(PENDING_RETRY_CAP_MS, WRITE_FLUSH_INTERVAL_MS * 2 ** Math.min(20, a));
  }

  private hasPendingWork(): boolean {
    return !!this.first(`SELECT 1 AS x FROM pending LIMIT 1`) || !!this.first(`SELECT 1 AS x FROM receipt_outbox LIMIT 1`);
  }

  /** Make the current visible content a new published digest version (M8). Must run inside a transaction. */
  private publishNewVersion(now: number, at?: number): number {
    const v = at !== undefined && at > this.metaNum("published_version") ? at : this.bumpDigestVersion();
    if (v > this.metaNum("digest_version")) this.setMeta("digest_version", v);
    this.setMeta("published_version", v);
    this.setMeta("published_at", now);
    return v;
  }

  /** Serialised: at most one runner at a time. Resolves true when nothing is left pending. */
  private runPending(): Promise<boolean> {
    const next = this.pendingChain.then(
      () => this.runPendingOnce(),
      () => this.runPendingOnce(),
    );
    this.pendingChain = next.catch(() => false);
    return next;
  }

  private async runPendingOnce(): Promise<boolean> {
    this.ensureSchema();
    const room = this.roomId();
    const forwarded = await this.runReceiptOutbox(room, "receipts");
    const rows = this.rows<PendingRow>(`SELECT * FROM pending ORDER BY seq`);
    let clean = forwarded;
    for (const row of rows) {
      const ev = JSON.parse(row.event_json) as PromotionEvent;
      let failed = false;
      let logIndex = row.log_index;
      if (logIndex === null) {
        let res: { index: number; root: string };
        try {
          res = await this.deps.logAppend(room, ev, row.log_op_id);
          if (!Number.isSafeInteger(res?.index) || res.index < 0) throw new Error("log: bad index");
        } catch (e) {
          console.error(JSON.stringify({ at: "room.pending.log", room, event_id: row.event_id, err: String(e) }));
          this.sql.exec(`UPDATE pending SET attempts = attempts + 1 WHERE seq = ?`, row.seq);
          // Log order = digest order: later events wait for this one.
          return false;
        }
        logIndex = res.index;
        // M8: a promotion becomes visible (log_index set) in the same transaction that publishes a new version. It
        // uses its reserved version unless a later version (e.g. a fail-safe demotion) was already published, in which
        // case it takes a fresh one: a published version's content never changes afterwards. Demotions were already
        // published when their state changed (applyTransitionsTx), so their log append changes nothing visible.
        const published = this.ctx.storage.transactionSync(() => {
          this.sql.exec(`UPDATE pending SET log_index = ? WHERE seq = ?`, res.index, row.seq);
          if (ev.type !== "promotion") return false;
          const p = this.first<{ state: string; log_index: number | null }>(`SELECT state, log_index FROM promoted WHERE claim_id = ?`, ev.claim_id);
          if (!p || p.log_index !== null) return false;
          this.sql.exec(`UPDATE promoted SET log_index = ? WHERE claim_id = ?`, res.index, ev.claim_id);
          if (p.state !== "active") return false;
          const v = this.publishNewVersion(Date.now(), ev.digest_version);
          // N11: the logged event keeps its reserved digest_version (the log is append-only and the leaf is already
          // hashed); the claim first appears in version v. Documented in SPEC.md; operators see the mapping here.
          if (v !== ev.digest_version)
            console.log(JSON.stringify({ at: "room.publish.version", room, event_id: ev.event_id, reserved: ev.digest_version, published: v }));
          return true;
        });
        if (published) this.broadcast({ type: "digest_changed", digest_version: this.metaNum("published_version") });
      }
      if (row.purged === 0) {
        try {
          await this.deps.purgeDigest(room, Math.max(ev.digest_version, this.metaNum("published_version")));
          this.sql.exec(`UPDATE pending SET purged = 1 WHERE seq = ?`, row.seq);
        } catch (e) {
          console.error(JSON.stringify({ at: "room.pending.purge", room, event_id: row.event_id, err: String(e) }));
          failed = true;
        }
      }
      if (row.emitted === 0) {
        try {
          // M6: emitEvent throws after its final attempt; the row then stays unemitted and is retried with backoff.
          // The event always carries its log index (the dream worker verifies it against the log).
          await this.deps.emitEvent(ev, logIndex);
          this.sql.exec(`UPDATE pending SET emitted = 1 WHERE seq = ?`, row.seq);
        } catch (e) {
          console.error(JSON.stringify({ at: "room.pending.emit", room, event_id: row.event_id, err: String(e) }));
          const info = isPermanentDeliveryError(e);
          if (info.permanent && logIndex !== null && row.purged === 1 && row.attempts + 1 >= MAX_OUTBOX_PERMANENT_ATTEMPTS) {
            console.error(JSON.stringify({ at: "room.pending.emit_dead_letter", room, event_id: row.event_id, status: info.status }));
            this.sql.exec(`UPDATE pending SET emitted = 1 WHERE seq = ?`, row.seq);
          } else {
            failed = true;
          }
        }
      }
      if (failed) {
        clean = false;
        this.sql.exec(`UPDATE pending SET attempts = attempts + 1 WHERE seq = ?`, row.seq);
      } else {
        this.sql.exec(`DELETE FROM pending WHERE seq = ?`, row.seq);
      }
    }
    // N1: candidate batches go after the events, so the dream worker has normally ingested the promotion (and its
    // candidates_commitment) first; a batch for a claim whose event is not emitted yet waits.
    if (!(await this.runReceiptOutbox(room, "candidates"))) clean = false;
    return clean;
  }

  /**
   * H5: forward queued receipt batches ("rb_") or, N1, candidate batches ("cb_"). A batch is deleted only after the
   * emit resolved. True if none of that kind is left.
   */
  private async runReceiptOutbox(room: string, kind: "receipts" | "candidates"): Promise<boolean> {
    const rows = this.rows<{ seq: number; batch_id: string; batch_json: string; attempts: number }>(
      `SELECT seq, batch_id, batch_json, attempts FROM receipt_outbox WHERE substr(batch_id, 1, 3) = ? ORDER BY seq`,
      kind === "candidates" ? "cb_" : "rb_",
    );
    let clean = true;
    for (const row of rows) {
      try {
        if (kind === "candidates") {
          const cb = JSON.parse(row.batch_json) as CandidateBatch;
          if (this.first(`SELECT 1 AS x FROM pending WHERE claim_id = ? AND emitted = 0`, cb.claim_id)) {
            clean = false;
            continue;
          }
          await this.deps.emitCandidates(cb);
        } else await this.deps.emitReceipts(JSON.parse(row.batch_json) as ReceiptBatch);
        this.sql.exec(`DELETE FROM receipt_outbox WHERE seq = ?`, row.seq);
      } catch (e) {
        const nextAttempts = row.attempts + 1;
        const { permanent, status } = isPermanentDeliveryError(e);
        console.error(JSON.stringify({ at: "room.pending.receipts", room, batch_id: row.batch_id, status, attempts: nextAttempts, err: String(e) }));
        if ((permanent && nextAttempts >= MAX_OUTBOX_PERMANENT_ATTEMPTS) || nextAttempts >= MAX_OUTBOX_ATTEMPTS) {
          console.error(JSON.stringify({ at: "room.outbox.dead_letter", room, batch_id: row.batch_id, status, attempts: nextAttempts }));
          this.ctx.storage.transactionSync(() => {
            this.sql.exec(
              `INSERT INTO dead_letter_outbox (batch_id, batch_json, status, attempts, dead_lettered_at) VALUES (?, ?, ?, ?, ?)`,
              row.batch_id,
              row.batch_json,
              status,
              nextAttempts,
              Date.now(),
            );
            this.sql.exec(`DELETE FROM receipt_outbox WHERE seq = ?`, row.seq);
          });
        } else {
          this.sql.exec(`UPDATE receipt_outbox SET attempts = attempts + 1 WHERE seq = ?`, row.seq);
          clean = false;
        }
      }
    }
    return clean;
  }

  /**
   * [ext] Dream worker: record that the sandbox re-check passed for a cluster (required for tier 2).
   * Idempotent per opId. Returns false if the cluster does not exist. Triggers a promotion check.
   */
  async markSandboxPassed(clusterId: string, opId: string): Promise<boolean> {
    if (!isOpId(opId) || typeof clusterId !== "string") return false;
    this.ensureSchema();
    const now = Date.now();
    const ok = this.ctx.storage.transactionSync(() => {
      const prior = this.opResult(opId);
      if (prior.found) return prior.result === "1";
      const exists = !!this.cluster(clusterId);
      // The pass is bound to the range last sent to the sandbox (probe_range); promote() re-checks it (H3).
      if (exists)
        this.sql.exec(`UPDATE clusters SET sandbox_passed = 1, sandbox_range = probe_range, dirty = 1 WHERE cluster_id = ?`, clusterId);
      this.recordOp(opId, "sandbox", exists ? "1" : "0", now);
      return exists;
    });
    if (ok) await this.ensureAlarm(now + WRITE_FLUSH_INTERVAL_MS);
    return ok;
  }

  /** Check every dirty, unpromoted cluster. Returns true if some check could not complete. */
  private async checkDirty(): Promise<boolean> {
    this.statusCache = new Map();
    try {
      return await this.checkDirtyPass();
    } finally {
      this.statusCache = null;
    }
  }

  private async checkDirtyPass(): Promise<boolean> {
    let incomplete = false;
    this.nearReady = 0;
    this.sql.exec(`UPDATE clusters SET dirty = 0 WHERE dirty = 1 AND promoted_claim_id IS NOT NULL`);
    this.sql.exec(`UPDATE clusters SET dirty = 0 WHERE dirty = 1 AND closed_at IS NOT NULL`);
    const dirty = this.rows<ClusterRow>(
      `SELECT * FROM clusters WHERE dirty = 1 AND promoted_claim_id IS NULL AND closed_at IS NULL ORDER BY created_at`,
    );
    if (dirty.length === 0) return false;
    const room = this.roomId();
    for (const cl of dirty) {
      // L1: clear dirty BEFORE any await. A stage() that lands during the awaits below sets it again and is picked up
      // by the next alarm, instead of being wiped by a clear after the await.
      this.sql.exec(`UPDATE clusters SET dirty = 0 WHERE cluster_id = ?`, cl.cluster_id);
      if (cl.risk_tier === 2) {
        try {
          await this.maybeSandbox(cl);
        } catch (e) {
          console.error(JSON.stringify({ at: "room.sandbox", room, cluster_id: cl.cluster_id, err: String(e) }));
        }
      }
      const cur = this.cluster(cl.cluster_id);
      if (!cur || cur.promoted_claim_id !== null || cur.closed_at !== null) continue;
      const members = this.members(cl.cluster_id);
      if (!cheapChecks(this.policyInput(cur, members), members).ok) continue;
      try {
        this.lastCheckNear = false;
        const ev = await this.promote(cl.cluster_id, await deriveOpId("promote", room, cl.cluster_id));
        // N6: "nearly ready" (re-check every ALARM_MIN_INTERVAL_MS) only when k orgs already COUNT; a cluster held up
        // by zero-reputation orgs waits for the next reputation change / regular dream tick instead.
        if (!ev && this.lastCheckNear && this.cluster(cl.cluster_id)?.closed_at === null) this.nearReady++;
      } catch (e) {
        console.error(JSON.stringify({ at: "room.promote", room, cluster_id: cl.cluster_id, err: String(e) }));
        this.sql.exec(`UPDATE clusters SET dirty = 1 WHERE cluster_id = ? AND promoted_claim_id IS NULL`, cl.cluster_id);
        incomplete = true;
      }
    }
    return incomplete;
  }

  /**
   * Tier-2 sandbox re-check without breaking blind staging (decision 8b). When a tier-2 cluster satisfies
   * every promotion rule except sandbox_passed, send its CANONICAL fix (kind, fix, version_range,
   * error_sig, room) to the SandboxAdapter (external runner outside workerd). On a validated pass, set
   * sandbox_passed; the caller then re-runs the normal check. Probes are rate-limited per cluster to one
   * per ALARM_MIN_INTERVAL_MS. Nothing client-reachable calls this; the dream worker never reads staging.
   */
  private async maybeSandbox(cl: ClusterRow): Promise<void> {
    const now = Date.now();
    if (cl.closed_at !== null) return;
    const all = this.members(cl.cluster_id);
    const cheapAll = cheapChecks(this.policyInput(cl, all, true), all);
    if (!cheapAll.ok) return;
    // N6: reputations first; agentStatus only for members of counted orgs (see liveMembers).
    const reps = await this.reputations(cheapAll.orgs);
    if (independentCount(cheapAll.orgs.filter((o) => isCountedReputation(reps.get(o)))) < K[2]) return;
    const members = await this.liveMembers(all, reps, this.statusCache ?? new Map());
    const asIfPassed = this.policyInput(cl, members, true);
    const cheap = cheapChecks(asIfPassed, members);
    if (!cheap.ok) return;
    const ready = readyToPromote(asIfPassed, members, reps);
    if (!ready.ready) return;
    const rep = representatives(ready, K[2]);
    if (!rep) {
      // R6: leave open until STAGED_TTL_MS or a 4th honest org rescues the cluster.
      return;
    }
    // A pass already recorded for exactly this range still holds; a pass for another range does not (H3).
    if (cl.sandbox_passed === 1 && cl.sandbox_range === rep.version_range) return;
    const last = cl.sandbox_checked_at;
    if (last !== null && last !== undefined && now - last < ALARM_MIN_INTERVAL_MS) return;
    const room = this.roomId();
    const seed = this.seedRow(members)!;
    const kind = seed.kind as FixKind;
    this.sql.exec(
      `UPDATE clusters SET sandbox_checked_at = ?, probe_range = ?,
         sandbox_passed = CASE WHEN sandbox_range = ? THEN sandbox_passed ELSE 0 END WHERE cluster_id = ?`,
      now,
      rep.version_range,
      rep.version_range,
      cl.cluster_id,
    );
    const passed = await this.deps.sandboxProbe({
      probe_id: (await deriveOpId("sandbox", room, cl.cluster_id)).slice(3),
      room,
      cluster_id: cl.cluster_id,
      error_sig: rep.error_sig ?? seed.error_sig,
      kind,
      fix: canonicalFix(kind, JSON.parse(seed.fix_json) as never) as Fix,
      version_range: rep.version_range,
      risk_tier: 2,
    });
    if (passed) await this.markSandboxPassed(cl.cluster_id, await deriveOpId("sandbox_passed", room, cl.cluster_id));
  }

  // -------------------------------------------------------------------------------------------
  // Transitions (demotion / retirement)
  // -------------------------------------------------------------------------------------------

  private async planTransitions(
    items: ReadonlyArray<{ claim_id: string; from: PromotedState | null; to: TransitionTo; reason: DemotionReason | RetirementReason }>,
  ): Promise<TransitionPlan[]> {
    const room = this.roomId();
    const now = Date.now();
    return Promise.all(
      items.map(async (it) => {
        const event_id = "evt_" + ulid(now);
        return { ...it, event_id, log_op_id: await deriveOpId("log", room, event_id) };
      }),
    );
  }

  /**
   * Must run inside a transaction. Returns the transitions actually applied.
   * M8 (fail-safe direction): a demotion / retirement removes the claim from the digest, so the new digest version is
   * PUBLISHED here, in the same transaction as the state change, before the log append. The log append and the event
   * emit follow through the pending pipeline. Thus a published version's content is a pure function of its number.
   */
  private applyTransitionsTx(plans: readonly TransitionPlan[], now: number): Array<{ claim_id: string; to: TransitionTo }> {
    const room = this.roomId();
    const out: Array<{ claim_id: string; to: TransitionTo }> = [];
    for (const p of plans) {
      const row = this.first<{ state: string; cluster_id: string }>(`SELECT state, cluster_id FROM promoted WHERE claim_id = ?`, p.claim_id);
      if (!row) continue;
      const from = row.state as PromotedState;
      if (p.from !== null && from !== p.from) continue;
      if (!allowedTransition(from, p.to)) continue;
      const version = this.bumpDigestVersion();
      const base = { event_id: p.event_id, room, claim_id: p.claim_id, cluster_id: row.cluster_id, at: now, digest_version: version };
      const ev: PromotionEvent =
        p.to === "retired"
          ? { ...base, type: "retirement", from, to: "retired", reason: p.reason as RetirementReason }
          : { ...base, type: "demotion", from, to: p.to, reason: p.reason as DemotionReason };
      this.sql.exec(`UPDATE promoted SET state = ?, updated_at = ? WHERE claim_id = ?`, p.to, now, p.claim_id);
      this.insertPending(ev, p.log_op_id, now);
      this.publishNewVersion(now, version);
      out.push({ claim_id: p.claim_id, to: p.to });
    }
    return out;
  }

  private async finishTransitions(changed: ReadonlyArray<{ claim_id: string; to: TransitionTo }>): Promise<void> {
    if (changed.length === 0) return;
    for (const c of changed) this.broadcast({ type: "claim_state", claim_id: c.claim_id, state: c.to });
    this.broadcast({ type: "digest_changed", digest_version: this.metaNum("published_version") });
    await this.afterSideEffectsQueued();
  }

  /** Every claim bound to sectionHash -> stale_reverify (the section changed). Returns how many changed. */
  async retireBySection(sectionHash: string, opId?: string): Promise<number> {
    return this.sectionTransition(sectionHash, "stale_reverify", "section_changed", opId, "retire_section");
  }

  /** [ext] A merged upstream docs fix: every claim bound to sectionHash -> retired. Returns how many changed. */
  async retireMerged(sectionHash: string, opId: string): Promise<number> {
    if (!isOpId(opId)) return 0;
    return this.sectionTransition(sectionHash, "retired", "docs_fix_merged", opId, "retire_merged");
  }

  private async sectionTransition(
    sectionHash: string,
    to: "stale_reverify" | "retired",
    reason: DemotionReason | RetirementReason,
    opId: string | undefined,
    opKind: string,
  ): Promise<number> {
    if (typeof sectionHash !== "string" || !HEX64_RE.test(sectionHash)) return 0;
    if (opId !== undefined && !isOpId(opId)) return 0;
    this.ensureSchema();
    if (opId !== undefined) {
      const prior = this.opResult(opId);
      if (prior.found) return Number(prior.result ?? 0);
    }
    const now = Date.now();
    const candidates = this.rows<{ claim_id: string; state: string }>(
      `SELECT claim_id, state FROM promoted WHERE section_hash = ? ORDER BY promoted_at, claim_id`,
      sectionHash,
    ).filter((r) => allowedTransition(r.state as PromotedState, to));
    const plans = await this.planTransitions(candidates.map((r) => ({ claim_id: r.claim_id, from: null, to, reason })));
    const changed = this.ctx.storage.transactionSync(() => {
      if (opId !== undefined && this.opResult(opId).found) return null;
      const ch = this.applyTransitionsTx(plans, now);
      this.sql.exec(
        `INSERT INTO sections (section_hash, first_seen, last_seen, changed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(section_hash) DO UPDATE SET changed_at = excluded.changed_at`,
        sectionHash,
        now,
        now,
        now,
      );
      if (opId !== undefined) this.recordOp(opId, opKind, String(ch.length), now);
      return ch;
    });
    if (changed === null) return Number(this.opResult(opId!).result ?? 0);
    await this.finishTransitions(changed);
    return changed.length;
  }

  // -------------------------------------------------------------------------------------------
  // Receipts
  // -------------------------------------------------------------------------------------------

  /**
   * Persist a verified receipt batch (one SQLite row) before returning, so a 200 to the client is durable
   * (decision 8c); aggregation still happens on the short flush alarm. Clients already coalesce receipts into
   * batches, so this is one bucket write per batch on a cluster, not one per receipt.
   */
  async receipts(batch: Receipt[], opId: string, token?: string): Promise<void> {
    if (!isOpId(opId) || !Array.isArray(batch) || batch.length === 0 || batch.length > MAX_RECEIPTS_PER_BATCH) return;
    const now = Date.now();
    // N7: the (gateway-verified) token of the batch. Its iat is kept per receipt (receipts of agents revoked later stop
    // counting) and the token is forwarded to the dream worker; a receipt whose org / agent key it does not name is
    // dropped. Without a token (direct internal callers), iat 0 and nothing to forward: the dream worker drops those.
    const tok = token === undefined ? null : peekAgentToken(token);
    if (tok && !tok.ok) return;
    const tp = tok?.ok ? tok.value.payload : null;
    const valid: InboxReceipt[] = [];
    for (const r of batch) {
      if (typeof r !== "object" || r === null) continue;
      const input = parseReceiptInput(
        { claim_id: r.claim_id, resolved: r.resolved, version: r.version, env_hash: r.env_hash, at: r.at },
        { now },
      );
      if (!input.ok) continue;
      const ag = r.agent as VerifiedAgent | undefined;
      if (typeof ag?.org !== "string" || !ORG_ID_RE.test(ag.org)) continue;
      if (typeof r.agent_key !== "string" || !ED25519_PUBKEY_RE.test(r.agent_key)) continue;
      if (tp && (tp.org !== ag.org || tp.agent_key !== r.agent_key)) continue;
      valid.push({
        ...input.value,
        sig: r.sig,
        agent_key: r.agent_key,
        agent: { org: ag.org, vendor: ag.vendor, harness: ag.harness },
        token_iat: tp?.iat ?? 0,
        ...(tp ? { token: token! } : {}),
      });
    }
    if (valid.length === 0) return;
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      if (this.opResult(opId).found) return;
      this.sql.exec(
        `INSERT OR IGNORE INTO receipt_inbox (op_id, batch_json, received_at) VALUES (?, ?, ?)`,
        opId,
        JSON.stringify(valid),
        now,
      );
    });
    await this.ensureAlarm(now + WRITE_FLUSH_INTERVAL_MS);
  }

  /** Aggregate persisted receipt batches + seen agents in one transaction, then re-aggregate touched claims. */
  private async flushBuffers(): Promise<void> {
    const inbox = this.rows<{ op_id: string; batch_json: string }>(`SELECT op_id, batch_json FROM receipt_inbox ORDER BY received_at, op_id`);
    if (inbox.length === 0 && this.seenBuf.size === 0) return;
    const now = Date.now();
    const batches: Array<[string, InboxReceipt[]]> = inbox.map((r) => [r.op_id, JSON.parse(r.batch_json) as InboxReceipt[]]);
    const seen = [...this.seenBuf];
    this.seenBuf = new Map();

    const claimIds = [...new Set(batches.flatMap(([, list]) => list.map((r) => r.claim_id)))];
    const live = new Set<string>();
    for (const id of claimIds) {
      if (this.first(`SELECT 1 AS x FROM promoted WHERE claim_id = ? AND state IN ('active','contested')`, id)) live.add(id);
    }
    const orgs = [...new Set(batches.flatMap(([, list]) => list.filter((r) => live.has(r.claim_id)).map((r) => r.agent.org)))];
    // Unreachable / malformed reputation -> weight 0 (fail closed against griefing).
    const reps = await this.reputations(orgs);
    // N7: only receipts whose agent is still valid (agentStatus, one lookup per org/agent/iat) are forwarded. All are
    // stored with their token iat; reaggregate re-checks validity at every evaluation, so a later revocation also counts.
    const statusCache = this.statusCache ?? new Map<string, Promise<boolean>>();
    const agentOk = new Map<string, boolean>();
    for (const [, list] of batches)
      for (const r of list) {
        if (!live.has(r.claim_id)) continue;
        const k = receiptAgentKey(r.agent.org, r.agent_key, r.token_iat ?? 0);
        if (!agentOk.has(k)) agentOk.set(k, false);
      }
    await Promise.all(
      [...agentOk.keys()].map(async (k) => {
        const [o, a, iat] = k.split("|") as [string, string, string];
        agentOk.set(k, await this.agentValid(o, a, Number(iat), statusCache));
      }),
    );

    const touched = new Set<string>();
    const room = this.roomId();
    const batchIds: string[] = [];
    for (let i = 0; i < Math.ceil(batches.reduce((n, [, l]) => n + l.length, 0) / MAX_FORWARDED_PER_BATCH) + 1; i++)
      batchIds.push("rb_" + ulid(now));
    this.ctx.storage.transactionSync(() => {
      // H5: verified receipts for live claims, deduplicated per (org, claim_id) (latest `at` wins), forwarded to the
      // dream worker through the outbox (same transaction as the receipts, so nothing is lost).
      const forward = new Map<string, ForwardedReceipt>();
      for (const [op, list] of batches) {
        this.sql.exec(`DELETE FROM receipt_inbox WHERE op_id = ?`, op);
        if (this.opResult(op).found) continue;
        this.recordOp(op, "receipts", null, now);
        for (const r of list) {
          this.seenUpsert(r.agent_key, now);
          if (!live.has(r.claim_id)) continue;
          const fk = r.agent.org + "|" + r.claim_id;
          const prev = forward.get(fk);
          if (agentOk.get(receiptAgentKey(r.agent.org, r.agent_key, r.token_iat ?? 0)) === true && (!prev || r.at >= prev.input.at))
            forward.set(fk, {
              input: { claim_id: r.claim_id, resolved: r.resolved, version: r.version, env_hash: r.env_hash, at: r.at },
              sig: r.sig,
              agent_key: r.agent_key,
              org: r.agent.org,
              weight: reps.get(r.agent.org)?.score ?? 0,
              ...(typeof r.token === "string" ? { token: r.token } : {}),
            });
          this.sql.exec(
            `INSERT INTO receipts (claim_id, principal, agent_key, resolved, version, env_hash, weight, at, received_at, token_iat)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(claim_id, principal, env_hash) DO UPDATE SET
               agent_key = excluded.agent_key,
               resolved = excluded.resolved,
               version = excluded.version,
               weight = excluded.weight,
               at = excluded.at,
               received_at = excluded.received_at,
               token_iat = excluded.token_iat
             WHERE excluded.at >= receipts.at`,
            r.claim_id,
            r.agent.org,
            r.agent_key,
            r.resolved ? 1 : 0,
            r.version,
            r.env_hash,
            reps.get(r.agent.org)?.score ?? 0,
            r.at,
            now,
            r.token_iat ?? 0,
          );
          touched.add(r.claim_id);
        }
      }
      for (const [k, at] of seen) this.seenUpsert(k, at);
      const all = [...forward.values()];
      for (let i = 0; i * MAX_FORWARDED_PER_BATCH < all.length; i++) {
        const batch: ReceiptBatch = { batch_id: batchIds[i]!, room, receipts: all.slice(i * MAX_FORWARDED_PER_BATCH, (i + 1) * MAX_FORWARDED_PER_BATCH) };
        this.sql.exec(
          `INSERT INTO receipt_outbox (batch_id, batch_json, created_at) VALUES (?, ?, ?)`,
          batch.batch_id,
          JSON.stringify(batch),
          now,
        );
      }
    });
    await this.reaggregate([...touched], reps);
    if (this.first(`SELECT 1 AS x FROM receipt_outbox LIMIT 1`)) await this.afterSideEffectsQueued();
  }

  private seenUpsert(agentKey: string, at: number): void {
    this.sql.exec(
      `INSERT INTO seen (agent_key, last_seen) VALUES (?, ?) ON CONFLICT(agent_key) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)`,
      agentKey,
      at,
    );
  }

  /**
   * Recompute receipt aggregates for claims and apply any demotions.
   * L6: weights are the senders' CURRENT reputation, looked up now (one RPC per distinct org, reusing `fresh` lookups
   * made moments ago by the flush); an org later found to be a Sybil loses its weight on the next evaluation.
   * The `weight` column keeps the flush-time value only for the forwarded batch / audit. Unreachable -> weight 0.
   */
  private async reaggregate(claimIds: readonly string[], fresh: ReadonlyMap<string, Reputation> = new Map()): Promise<void> {
    if (claimIds.length === 0) return;
    const items: Array<{ claim_id: string; from: PromotedState; to: TransitionTo; reason: DemotionReason }> = [];
    type Rcpt = { principal: string; agent_key: string; token_iat: number | null; resolved: number; version: string; env_hash: string; at: number };
    const byClaim = new Map<string, Rcpt[]>();
    for (const id of claimIds)
      byClaim.set(
        id,
        this.rows<Rcpt>(`SELECT principal, agent_key, token_iat, resolved, version, env_hash, at FROM receipts WHERE claim_id = ?`, id),
      );
    // R5: fetch reputations FIRST (capped per pass) and skip agentStatus for orgs below COUNTED_SCORE_FLOOR.
    const orgs = [...new Set([...byClaim.values()].flat().map((r) => r.principal))];
    const reps = new Map(fresh);
    const missingOrgs = orgs.filter((o) => !fresh.has(o)).slice(0, MAX_REAGGREGATE_REP_LOOKUPS);
    for (const [o, r] of await this.reputations(missingOrgs)) reps.set(o, r);
    // N7: receipts of agents that are no longer valid (revoked key, org-level cut-off, rotation) stop counting.
    // Only counted orgs (>= COUNTED_SCORE_FLOOR) trigger agentStatus, capped per pass.
    const cache = this.statusCache ?? new Map<string, Promise<boolean>>();
    const agentKeys = [
      ...new Set(
        [...byClaim.values()]
          .flat()
          .filter((r) => isCountedReputation(reps.get(r.principal)))
          .map((r) => receiptAgentKey(r.principal, r.agent_key, r.token_iat ?? 0)),
      ),
    ].slice(0, MAX_REAGGREGATE_STATUS_LOOKUPS);
    const okAgents = new Set<string>();
    await Promise.all(
      agentKeys.map(async (k) => {
        const [o, a, iat] = k.split("|") as [string, string, string];
        if (await this.agentValid(o, a, Number(iat), cache)) okAgents.add(k);
      }),
    );
    for (const [id, list] of byClaim)
      byClaim.set(
        id,
        list.filter((r) => isCountedReputation(reps.get(r.principal)) && okAgents.has(receiptAgentKey(r.principal, r.agent_key, r.token_iat ?? 0))),
      );
    for (const id of claimIds) {
      const p = this.first<{ state: string; version_range: string }>(`SELECT state, version_range FROM promoted WHERE claim_id = ?`, id);
      if (!p) continue;
      const rs = (byClaim.get(id) ?? []).map(
        (r): StoredReceipt => ({
          principal: r.principal,
          version: r.version,
          env_hash: r.env_hash,
          at: r.at,
          resolved: r.resolved === 1,
          weight: reps.get(r.principal)?.score ?? 0,
        }),
      );
      const from = p.state as PromotedState;
      const to = nextStateFromReceipts(from, aggregateReceipts(p.version_range, rs));
      if (to !== from && (to === "contested" || to === "stale_reverify")) items.push({ claim_id: id, from, to, reason: "failed_receipts" });
    }
    if (items.length === 0) return;
    const plans = await this.planTransitions(items);
    const now = Date.now();
    const changed = this.ctx.storage.transactionSync(() => this.applyTransitionsTx(plans, now));
    await this.finishTransitions(changed);
  }

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------

  /**
   * Promoted, active, logged claims only. Never reads `staged`.
   *
   * The "exposed" invariant (decision 8d) is checked here, server-side, on every digest build, by PROVENANCE (H4): an
   * entry is served only if it is an active, logged row of `promoted` whose own cluster records it as that cluster's
   * promotion (clusters.promoted_claim_id = claim_id), i.e. it was minted by promote(). Ids are not compared with
   * `staged`, so a staged row (whatever claim_id a client picked) can never suppress an active claim. Violations
   * are withheld (fail closed), logged, and counted in meta `exposed` (served by metrics()). By construction 0.
   * The body is a pure function of digest_version (M8): generated_at is the publication time of that version.
   */
  async digest(): Promise<Digest> {
    // N3: a room that was never written has nothing to serve; answer without creating its schema.
    if (this.fresh) return { room: this.freshRoomId(), digest_version: 0, generated_at: 0, claims: [] };
    const rows = this.rows<PromotedRow>(`SELECT * FROM promoted WHERE state = 'active' AND log_index IS NOT NULL ORDER BY promoted_at, claim_id`);
    let exposed = 0;
    const safe = rows.filter((r) => {
      const ok = !!this.first(
        `SELECT 1 AS x FROM promoted p JOIN clusters c ON c.cluster_id = p.cluster_id AND c.promoted_claim_id = p.claim_id
          WHERE p.claim_id = ? AND p.state = 'active' AND p.log_index IS NOT NULL`,
        r.claim_id,
      );
      if (!ok) exposed++;
      return ok;
    });
    this.digestsBuilt++;
    this.entriesChecked += rows.length;
    if (exposed > 0) {
      console.error(JSON.stringify({ at: "room.digest.exposed", room: this.roomId(), exposed }));
      this.setMeta("exposed", this.metaNum("exposed") + exposed);
    }
    const sigsByClaim =
      safe.length === 0
        ? new Map<string, string[]>()
        : new Map(
            this.rows<{ claim_id: string; error_sigs_json: string }>(
              `SELECT claim_id, error_sigs_json FROM promoted_error_sigs WHERE claim_id IN (${safe.map(() => "?").join(",")})`,
              ...safe.map((r) => r.claim_id),
            ).map((r) => [r.claim_id, JSON.parse(r.error_sigs_json) as string[]]),
          );
    const claims = safe.map((r) => {
      const e = {
        claim_id: r.claim_id,
        cluster_id: r.cluster_id,
        error_sig: r.error_sig,
        section_hash: r.section_hash,
        version_range: r.version_range,
        kind: r.kind,
        fix: JSON.parse(r.fix_json),
        risk_tier: r.risk_tier,
        state: "active",
        principals: r.principals,
        vendors: r.vendors,
        evidence: JSON.parse(r.evidence_json),
        promoted_at: r.promoted_at,
        log_index: r.log_index,
      } as DigestEntry;
      const sigs = sigsByClaim.get(r.claim_id);
      if (sigs && isValidErrorSigs(sigs, r.error_sig)) e.error_sigs = sigs;
      if (r.source_ref !== null) e.source_ref = r.source_ref;
      return e;
    });
    return {
      room: this.roomId(),
      digest_version: this.metaNum("published_version"),
      generated_at: this.metaNum("published_at"),
      claims,
    };
  }

  /** Counts only. Never derived from staging. */
  async status(): Promise<RoomStatus> {
    if (this.fresh) return { room: this.freshRoomId(), agents_seen_week: 0, active_claims: 0 };
    const now = Date.now();
    const agents = this.first<{ n: number }>(`SELECT COUNT(*) AS n FROM seen WHERE last_seen >= ?`, now - WEEK_MS)?.n ?? 0;
    const active = this.first<{ n: number }>(`SELECT COUNT(*) AS n FROM promoted WHERE state = 'active' AND log_index IS NOT NULL`)?.n ?? 0;
    return { room: this.roomId(), agents_seen_week: agents, active_claims: active };
  }

  /** Counts only, for the dashboard (RoomMetrics). Never derived from staging. */
  async metrics(): Promise<RoomMetrics> {
    const open = this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
    const presence = presenceCounts(open.map((ws) => ws.deserializeAttachment() as RoomSocketAttachment | null));
    if (this.fresh)
      return {
        room: this.freshRoomId(),
        digest_version: 0,
        claims: { active: 0, contested: 0, stale_reverify: 0, retired: 0 },
        receipts: { resolved: 0, failed: 0 },
        presence,
        agents_seen_week: 0,
        recent: [],
        exposure: { digests_built: this.digestsBuilt, entries_checked: this.entriesChecked, exposed: 0 },
      };
    const now = Date.now();
    const byState = new Map(
      this.rows<{ state: string; n: number }>(`SELECT state, COUNT(*) AS n FROM promoted GROUP BY state`).map((r) => [r.state, r.n]),
    );
    const rc = this.rows<{ resolved: number; n: number }>(`SELECT resolved, COUNT(*) AS n FROM receipts GROUP BY resolved`);
    const recent = this.rows<{ claim_id: string; kind: string; state: string; log_index: number | null; promoted_at: number }>(
      `SELECT claim_id, kind, state, log_index, promoted_at FROM promoted WHERE log_index IS NOT NULL ORDER BY promoted_at DESC, claim_id LIMIT 20`,
    );
    return {
      room: this.roomId(),
      digest_version: this.metaNum("published_version"),
      claims: {
        active: byState.get("active") ?? 0,
        contested: byState.get("contested") ?? 0,
        stale_reverify: byState.get("stale_reverify") ?? 0,
        retired: byState.get("retired") ?? 0,
      },
      receipts: { resolved: rc.find((r) => r.resolved === 1)?.n ?? 0, failed: rc.find((r) => r.resolved === 0)?.n ?? 0 },
      presence,
      agents_seen_week: this.first<{ n: number }>(`SELECT COUNT(*) AS n FROM seen WHERE last_seen >= ?`, now - WEEK_MS)?.n ?? 0,
      recent: recent.map((r) => ({
        claim_id: r.claim_id,
        kind: r.kind as FixKind,
        state: r.state as PromotedState,
        log_index: r.log_index,
        promoted_at: r.promoted_at,
      })),
      exposure: { digests_built: this.digestsBuilt, entries_checked: this.entriesChecked, exposed: this.metaNum("exposed") },
    };
  }

  /** Counts-only staging aggregates per error_sig (internal RPC for the dream worker; see RoomRPC). */
  async failureStats(): Promise<RoomFailureStat[]> {
    if (this.fresh) return [];
    const room = this.roomId();
    const rows = this.rows<{ error_sig: string; reports: number; orgs: number; variants: number; first_seen: number; last_seen: number }>(
      `SELECT error_sig, COUNT(*) AS reports, COUNT(DISTINCT principal) AS orgs, COUNT(DISTINCT cluster_id) AS variants,
              MIN(created_at) AS first_seen, MAX(created_at) AS last_seen
         FROM staged GROUP BY error_sig ORDER BY reports DESC LIMIT 200`,
    );
    return rows.map((r) => ({
      room,
      ...r,
      kind:
        this.first<{ kind: string }>(
          `SELECT kind, COUNT(*) AS n FROM staged WHERE error_sig = ? GROUP BY kind ORDER BY n DESC, kind LIMIT 1`,
          r.error_sig,
        )?.kind ?? null,
    }));
  }

  // -------------------------------------------------------------------------------------------
  // WebSocket tickets
  // -------------------------------------------------------------------------------------------

  /**
   * Issue a single-use WS ticket (valid WS_TICKET_TTL_MS) bound to this room and the gateway-verified agent.
   * Only the SHA-256 of the ticket is stored; fetch() consumes it atomically.
   */
  async issueWsTicket(agent: VerifiedAgent, agentKey: string, token?: AgentTokenTimes): Promise<WsTicketResponse> {
    if (
      typeof agent?.org !== "string" ||
      !ORG_ID_RE.test(agent.org) ||
      typeof agent.harness !== "string" ||
      !HARNESS_RE.test(agent.harness) ||
      typeof agent.vendor !== "string" ||
      !VENDOR_RE.test(agent.vendor) ||
      typeof agentKey !== "string" ||
      !ED25519_PUBKEY_RE.test(agentKey)
    )
      throw new Error("issueWsTicket: bad agent");
    const now = Date.now();
    // Token times (L7: the socket closes when the token expires). Without them: iat 0 (any org-level cut-off or
    // rotation closes the socket) and an expiry of one ticket lifetime.
    const iat = token && Number.isSafeInteger(token.iat) && token.iat >= 0 ? token.iat : 0;
    const exp = token && Number.isSafeInteger(token.exp) && token.exp > 0 ? token.exp : now + WS_TICKET_TTL_MS;
    const ticket = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await sha256Hex(ticket);
    const expires_at = now + WS_TICKET_TTL_MS;
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM ws_tickets WHERE expires_at < ?`, now);
      this.sql.exec(
        `INSERT INTO ws_tickets (ticket_hash, org, harness, vendor, agent_key, expires_at, token_iat, token_exp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        hash,
        agent.org,
        agent.harness,
        agent.vendor,
        agentKey,
        expires_at,
        iat,
        exp,
      );
    });
    return { ticket, expires_at };
  }

  /** Atomically consume a ticket. Null if unknown, already used or expired. */
  private async consumeTicket(ticket: string): Promise<BoundSocket | null> {
    if (!WS_TICKET_RE.test(ticket)) return null;
    if (this.fresh) return null;
    const hash = await sha256Hex(ticket);
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const row = this.first<{
        org: string;
        agent_key: string;
        harness: string;
        expires_at: number;
        token_iat: number | null;
        token_exp: number | null;
      }>(`SELECT org, agent_key, harness, expires_at, token_iat, token_exp FROM ws_tickets WHERE ticket_hash = ?`, hash);
      this.sql.exec(`DELETE FROM ws_tickets WHERE ticket_hash = ?`, hash);
      if (!row || row.expires_at < now) return null;
      return {
        org: row.org,
        agent_key: row.agent_key,
        harness: row.harness,
        iat: row.token_iat ?? 0,
        exp: row.token_exp ?? row.expires_at,
      };
    });
  }

  // -------------------------------------------------------------------------------------------
  // Socket validity (L7)
  // -------------------------------------------------------------------------------------------

  /**
   * [internal] Re-check open sockets now (a Principal DO calls this after a revocation or rotation). Returns how many
   * sockets were closed.
   */
  async recheckSockets(org?: string): Promise<number> {
    return this.checkSockets(typeof org === "string" && ORG_ID_RE.test(org) ? org : undefined);
  }

  /**
   * Close sockets whose token expired (local check), and sockets whose agent is no longer valid (agentStatus, one
   * lookup per distinct org/agent/iat). A failed lookup keeps the socket open until the next check (a Principal DO
   * outage must not drop every client at once); the gateway refuses new upgrades with a revoked token anyway.
   */
  private async checkSockets(org?: string): Promise<number> {
    const now = Date.now();
    const open = this.ctx.getWebSockets(org === undefined ? "room" : "org:" + org).filter((w) => w.readyState === WebSocket.OPEN);
    let closed = 0;
    const lookups = new Map<string, { org: string; key: string; iat: number; sockets: WebSocket[] }>();
    for (const ws of open) {
      const a = ws.deserializeAttachment() as RoomSocketAttachment | null;
      const o = a?.gateway_org ?? null;
      if (!a || o === null || a.agent_key === null) continue;
      if (!(a.token_exp > now)) {
        this.closeWith(ws, CLOSE_POLICY, "unauthorized");
        closed++;
        continue;
      }
      const k = o + "|" + a.agent_key + "|" + a.token_iat;
      const e = lookups.get(k) ?? { org: o, key: a.agent_key, iat: a.token_iat, sockets: [] };
      e.sockets.push(ws);
      lookups.set(k, e);
    }
    await Promise.all(
      [...lookups.values()].map(async (e) => {
        let valid = true;
        try {
          valid = (await this.deps.agentStatus(e.org, e.key, e.iat))?.valid === true;
        } catch {
          valid = true;
        }
        if (valid) return;
        for (const ws of e.sockets) {
          this.closeWith(ws, CLOSE_POLICY, "unauthorized");
          closed++;
        }
      }),
    );
    if (org === undefined) this.lastSocketCheck = now;
    if (closed > 0) this.schedulePresence();
    return closed;
  }

  /** Close sockets whose token has expired (local, no RPC). */
  private closeExpiredSockets(now: number): void {
    let closed = 0;
    for (const ws of this.ctx.getWebSockets("room")) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const a = ws.deserializeAttachment() as RoomSocketAttachment | null;
      if (a && !(a.token_exp > now)) {
        this.closeWith(ws, CLOSE_POLICY, "unauthorized");
        closed++;
      }
    }
    if (closed > 0) this.schedulePresence();
  }

  /** When the alarm must next look at sockets: the earliest token expiry, or the periodic re-check. Infinity if none. */
  private nextSocketCheck(now: number): number {
    let next = Number.POSITIVE_INFINITY;
    for (const ws of this.ctx.getWebSockets("room")) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const a = ws.deserializeAttachment() as RoomSocketAttachment | null;
      if (!a) continue;
      next = Math.min(next, now + SOCKET_CHECK_INTERVAL_MS, Math.max(now + 1, a.token_exp));
    }
    return next;
  }

  // -------------------------------------------------------------------------------------------
  // Alarm
  // -------------------------------------------------------------------------------------------

  override async alarm(): Promise<void> {
    if (this.fresh && this.seenBuf.size === 0) return;
    this.ensureSchema();
    const now = Date.now();
    let retryAt = Number.POSITIVE_INFINITY;
    // While the handler runs, ensureAlarm() calls (ours and interleaved RPCs') are collected and the
    // single alarm is set once at the end: getAlarm() inside the handler still reports the running alarm.
    this.inAlarm = true;
    this.wantAlarm = Number.POSITIVE_INFINITY;
    try {
      try {
        await this.flushBuffers();
      } catch (e) {
        console.error(JSON.stringify({ at: "room.alarm.flush", err: String(e) }));
        retryAt = Math.min(retryAt, now + WRITE_FLUSH_INTERVAL_MS);
      }
      try {
        if (await this.checkDirty()) retryAt = Math.min(retryAt, now + DIRTY_RETRY_MS);
      } catch (e) {
        console.error(JSON.stringify({ at: "room.alarm.check", err: String(e) }));
        retryAt = Math.min(retryAt, now + DIRTY_RETRY_MS);
      }
      if (!(await this.runPending())) retryAt = Math.min(retryAt, now + this.pendingBackoff());

      try {
        // L7: expired tokens are closed on every alarm; the agentStatus re-check runs every SOCKET_CHECK_INTERVAL_MS.
        if (now - this.lastSocketCheck >= SOCKET_CHECK_INTERVAL_MS) await this.checkSockets();
        else this.closeExpiredSockets(now);
      } catch (e) {
        console.error(JSON.stringify({ at: "room.alarm.sockets", err: String(e) }));
      }

      const dreamDue = this.getMeta("dream_due");
      if (dreamDue !== null && now >= Number(dreamDue)) {
        try {
          await this.dream(now);
        } catch (e) {
          console.error(JSON.stringify({ at: "room.alarm.dream", err: String(e) }));
          this.setMeta("dream_due", now + ALARM_MIN_INTERVAL_MS);
        }
      }
    } finally {
      this.inAlarm = false;
      // Reschedule: the single alarm fires at the earliest due job.
      let next = Math.min(retryAt, this.wantAlarm);
      if (this.seenBuf.size > 0 || this.first(`SELECT 1 AS x FROM receipt_inbox LIMIT 1`))
        next = Math.min(next, Date.now() + WRITE_FLUSH_INTERVAL_MS);
      if (this.hasPendingWork()) next = Math.min(next, Date.now() + this.pendingBackoff());
      const due = this.getMeta("dream_due");
      if (due !== null) next = Math.min(next, Math.max(Number(due), Date.now() + 1));
      next = Math.min(next, this.nextSocketCheck(Date.now()));
      if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
    }
  }

  /**
   * Dream tick (at most every ALARM_MIN_INTERVAL_MS): expire stale staging, re-run the promotion check
   * on every open cluster (reputations change), re-aggregate receipts, prune bookkeeping.
   */
  private async dream(now: number): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `DELETE FROM staged WHERE created_at < ? AND cluster_id IN (SELECT cluster_id FROM clusters WHERE promoted_claim_id IS NULL)`,
        now - STAGED_TTL_MS,
      );
      this.sql.exec(`DELETE FROM claim_bytes WHERE claim_id NOT IN (SELECT claim_id FROM staged)`);
      this.sql.exec(
        `DELETE FROM clusters WHERE promoted_claim_id IS NULL AND NOT EXISTS (SELECT 1 FROM staged s WHERE s.cluster_id = clusters.cluster_id)`,
      );
      this.sql.exec(`UPDATE clusters SET dirty = 1 WHERE promoted_claim_id IS NULL AND closed_at IS NULL`);
      this.sql.exec(`DELETE FROM ops WHERE at < ?`, now - WEEK_MS);
      this.sql.exec(`DELETE FROM seen WHERE last_seen < ?`, now - WEEK_MS);
      this.sql.exec(`DELETE FROM ws_tickets WHERE expires_at < ?`, now);
      // R15: prune expired promotion_candidates / candidate_commitments once delivered (not in receipt_outbox).
      const inFlightCb = new Set(
        this.rows<{ batch_json: string }>(`SELECT batch_json FROM receipt_outbox WHERE substr(batch_id, 1, 3) = 'cb_'`).map(
          (r) => (JSON.parse(r.batch_json) as CandidateBatch).claim_id,
        ),
      );
      const oldCands = this.rows<{ claim_id: string }>(
        `SELECT DISTINCT claim_id FROM promotion_candidates WHERE created_at < ?`,
        now - STAGED_TTL_MS,
      );
      for (const { claim_id } of oldCands) {
        if (!inFlightCb.has(claim_id)) this.sql.exec(`DELETE FROM promotion_candidates WHERE claim_id = ?`, claim_id);
      }
      this.sql.exec(
        `DELETE FROM candidate_commitments
         WHERE NOT EXISTS (SELECT 1 FROM promotion_candidates pc WHERE pc.claim_id = candidate_commitments.claim_id)
           AND NOT EXISTS (SELECT 1 FROM promoted p WHERE p.claim_id = candidate_commitments.claim_id AND p.promoted_at >= ?)`,
        now - STAGED_TTL_MS,
      );
      this.setMeta("last_dream_at", now);
    });
    const incomplete = await this.checkDirty();
    const live = this.rows<{ claim_id: string }>(
      `SELECT DISTINCT r.claim_id FROM receipts r JOIN promoted p ON p.claim_id = r.claim_id WHERE p.state IN ('active','contested')`,
    ).map((r) => r.claim_id);
    await this.reaggregate(live);

    const oldest = this.first<{ t: number | null }>(
      `SELECT MIN(s.created_at) AS t FROM staged s JOIN clusters c ON c.cluster_id = s.cluster_id WHERE c.promoted_claim_id IS NULL`,
    )?.t;
    if (oldest === null || oldest === undefined) this.delMeta("dream_due");
    else if (this.nearReady > 0 || incomplete) this.setMeta("dream_due", now + ALARM_MIN_INTERVAL_MS);
    else this.setMeta("dream_due", Math.max(now + ALARM_MIN_INTERVAL_MS, Math.min(oldest + STAGED_TTL_MS, now + DAY_MS)));
  }

  // -------------------------------------------------------------------------------------------
  // WebSockets (Hibernation API)
  // -------------------------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket")
      return new Response(JSON.stringify({ error: "upgrade_required" }), { status: 426, headers: { "content-type": "application/json" } });
    if (!this.roomIdOrNull(request.headers.get(INTERNAL_HEADERS.room))) return new Response(null, { status: 404 });
    // Exactly one authentication path (see sockets.ts): gateway-verified headers, or a ticket we issued.
    let bound: BoundSocket | null = null;
    const ticket = request.headers.get(INTERNAL_HEADERS.wsTicket);
    if (ticket !== null) bound = await this.consumeTicket(ticket);
    else {
      const v = verifiedAgentFromHeaders(request.headers);
      bound = v ? { org: v.agent.org, agent_key: v.agent_key, harness: v.agent.harness, iat: v.iat, exp: v.exp } : null;
    }
    const now = Date.now();
    if (bound === null || !(bound.exp > now))
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });
    // L8: the kind follows the authenticated harness; the forwarded x-cm-client can only lower it to "dashboard".
    const client = clientKindFor(bound.harness, parseClientKind(request.headers.get(INTERNAL_HEADERS.client)));
    // L8: cap open sockets per org (presence inflation / resource use). Tagged by org at accept time.
    // R1: the cap is per independence key (registrable domain), so sibling subdomain orgs share one cap.
    const orgTag = "org:" + bound.org;
    const ikTag = "ik:" + independenceKey(bound.org);
    const openForKey = this.ctx.getWebSockets(ikTag).filter((w) => w.readyState === WebSocket.OPEN).length;
    if (openForKey >= this.socketCapPerOrg)
      return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "content-type": "application/json" } });
    const pair = new WebSocketPair();
    const clientWs = pair[0];
    const serverWs = pair[1];
    const tags = ["room", orgTag, "client:" + client, ikTag];
    this.ctx.acceptWebSocket(serverWs, tags);
    const att = newAttachment(client, bound.org, now, { iat: bound.iat, exp: bound.exp });
    att.agent_key = bound.agent_key;
    serverWs.serializeAttachment(att);
    // L7: the org's Principal DO learns this room holds its sockets (a revocation then re-checks them at once), and the
    // alarm closes the socket at token expiry / re-checks it periodically. Neither failure blocks the upgrade.
    const room = this.roomIdOrNull();
    if (room) {
      try {
        await this.deps.noteSocketRoom(bound.org, room);
      } catch (e) {
        console.error(JSON.stringify({ at: "room.ws.note", err: String(e) }));
      }
    }
    await this.ensureAlarm(Math.min(now + SOCKET_CHECK_INTERVAL_MS, Math.max(now + 1, bound.exp)));
    return new Response(null, { status: 101, webSocket: clientWs });
  }

  private send(ws: WebSocket, m: ServerMessage): void {
    try {
      ws.send(encodeMessage(m));
    } catch {
      /* socket already closing */
    }
  }

  private broadcast(m: ServerMessage): void {
    const frame = encodeMessage(m);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as RoomSocketAttachment | null;
      if (!a?.hello) continue;
      try {
        ws.send(frame);
      } catch {
        /* ignore */
      }
    }
  }

  private closeWith(ws: WebSocket, code: number, err: "unauthorized" | "rate_limited" | "too_large"): void {
    this.send(ws, { type: "error", code: err });
    try {
      ws.close(code, err);
    } catch {
      /* ignore */
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const now = Date.now();
    const a = ws.deserializeAttachment() as RoomSocketAttachment | null;
    if (!a) return this.closeWith(ws, CLOSE_POLICY, "unauthorized");
    if (!takeToken(a, now)) {
      a.strikes++;
      ws.serializeAttachment(a);
      if (a.strikes >= MAX_STRIKES) return this.closeWith(ws, CLOSE_POLICY, "rate_limited");
      return this.send(ws, { type: "error", code: "rate_limited" });
    }
    const parsed = parseClientMessage(message);
    if (!parsed.ok) {
      ws.serializeAttachment(a);
      if (parsed.error.code === "too_large") return this.closeWith(ws, CLOSE_TOO_BIG, "too_large");
      return this.send(ws, { type: "error", code: "bad_frame" });
    }
    const m = parsed.value;
    switch (m.type) {
      case "ping":
        ws.serializeAttachment(a);
        return this.send(ws, { type: "pong" });
      case "hello": {
        const peek = peekAgentToken(m.token);
        if (!peek.ok) return this.closeWith(ws, CLOSE_POLICY, "unauthorized");
        let org: string;
        if (a.gateway_org !== null) {
          // The hello token must name the org (and agent key) the upgrade was authenticated as.
          if (peek.value.payload.org !== a.gateway_org) return this.closeWith(ws, CLOSE_POLICY, "unauthorized");
          if (a.agent_key !== null && peek.value.payload.agent_key !== a.agent_key)
            return this.closeWith(ws, CLOSE_POLICY, "unauthorized");
          org = a.gateway_org;
        } else {
          let v: VerifiedAgent | null = null;
          try {
            v = await this.deps.verifyAgent(m.token);
          } catch {
            v = null;
          }
          if (!v || v.org !== peek.value.payload.org) return this.closeWith(ws, CLOSE_POLICY, "unauthorized");
          org = v.org;
        }
        a.hello = true;
        a.org = org;
        // L8: the client kind was fixed at the upgrade from the authenticated harness; the hello's `client` cannot change
        // it, so a socket cannot promote itself from "dashboard"/"mcp" to "people" by what it says in hello.
        a.agent_key = peek.value.payload.agent_key;
        a.presence = a.client === "mcp" ? "working" : "reading";
        a.last_presence_at = now;
        ws.serializeAttachment(a);
        if (a.client !== "dashboard") {
          this.seenBuf.set(peek.value.payload.agent_key, now);
          await this.ensureAlarm(now + WRITE_FLUSH_INTERVAL_MS);
        }
        const published = this.fresh ? 0 : this.metaNum("published_version");
        if (published > m.last_digest_version) this.send(ws, { type: "digest_changed", digest_version: published });
        this.schedulePresence();
        return;
      }
      case "presence": {
        if (!a.hello) {
          ws.serializeAttachment(a);
          return this.send(ws, { type: "error", code: "hello_required" });
        }
        // Coalesced: at most one accepted presence change per PRESENCE_MIN_INTERVAL_MS per socket.
        if (now - a.last_presence_at >= PRESENCE_MIN_INTERVAL_MS && a.presence !== m.state) {
          a.presence = m.state;
          a.last_presence_at = now;
          this.schedulePresence();
        }
        ws.serializeAttachment(a);
        return;
      }
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
    } catch {
      /* already closed */
    }
    this.schedulePresence();
  }

  override async webSocketError(_ws: WebSocket, _error: unknown): Promise<void> {
    this.schedulePresence();
  }

  /** Coalesce presence_summary broadcasts (at most one per WRITE_FLUSH_INTERVAL_MS, only on change). */
  private schedulePresence(): void {
    if (this.presenceTimer !== null) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      this.flushPresence();
    }, WRITE_FLUSH_INTERVAL_MS);
  }

  /** Broadcast the current presence summary if it changed since the last broadcast. */
  private flushPresence(): void {
    const open = this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
    const counts = presenceCounts(open.map((ws) => ws.deserializeAttachment() as RoomSocketAttachment | null));
    const key = counts.people + ":" + counts.agents;
    if (key === this.lastPresence) return;
    this.lastPresence = key;
    this.broadcast({ type: "presence_summary", ...counts });
  }
}
