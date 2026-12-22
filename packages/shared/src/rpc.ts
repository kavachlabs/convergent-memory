/**
 * Durable Object RPC contracts (section 5). Every mutating call carries `opId`; callers retry a failed
 * call with the SAME opId and the callee dedupes in SQLite.
 *
 * Methods marked [ext] are additions beyond the spec's listing, needed by the gateway routes in section 5.
 */

import type { RoomMetrics, WsTicketResponse } from "./api";
import type { Digest, Receipt, RoomStatus, SignedClaim, VerifiedAgent } from "./claim";
import type { ConsistencyProof, InclusionProof, LogEntry, PromotionEvent, TreeHead } from "./events";
import type { VerificationMethod } from "./identity";

/** One per room, addressed by idFromName(roomId). The room learns its roomId from ctx.id.name. */
export interface RoomRPC {
  /** Promoted, active claims. Never includes anything staged. */
  digest(): Promise<Digest>;
  /** Insert into blind staging; runs the promotion check. Always { accepted: true } for a well-formed claim. */
  stage(c: SignedClaim, opId: string): Promise<{ accepted: boolean }>;
  /**
   * Buffer verified receipts for aggregation on the alarm. `token` (N7): the gateway-verified agent token the batch was
   * submitted with; the room keeps its iat (receipts of agents revoked later stop counting) and forwards it with each
   * receipt so the dream worker can check the org <-> agent_key binding. Receipts that do not match it are dropped.
   */
  receipts(batch: Receipt[], opId: string, token?: string): Promise<void>;
  /** Called by the room itself when a cluster passes readyToPromote. Null if not (or no longer) promotable. */
  promote(clusterId: string, opId: string): Promise<PromotionEvent | null>;
  /** Move every claim bound to sectionHash to stale_reverify/retired. Returns how many changed. */
  retireBySection(sectionHash: string, opId?: string): Promise<number>;
  /** [ext] A merged upstream docs fix: every claim bound to sectionHash -> retired. Returns how many changed. */
  retireMerged(sectionHash: string, opId: string): Promise<number>;
  /**
   * [ext] Record that the external sandbox re-check passed for a cluster (required for tier 2). Idempotent
   * per opId; false if the cluster does not exist. Normally called by the room's own alarm after a
   * SandboxAdapter pass; exposed for operators. Not reachable from any client route.
   */
  markSandboxPassed(clusterId: string, opId: string): Promise<boolean>;
  /** [ext] Counts only (rooms.status). */
  status(): Promise<RoomStatus>;
  /** [ext] Counts only (dashboard), see RoomMetrics. */
  metrics(): Promise<RoomMetrics>;
  /**
   * [ext] Issue a single-use WebSocket ticket bound to this room and the (gateway-verified) agent.
   * Not idempotent by design: a retried call just issues another short-lived ticket.
   */
  issueWsTicket(agent: VerifiedAgent, agentKey: string, token?: AgentTokenTimes): Promise<WsTicketResponse>;
  /**
   * [internal] Re-check open sockets now (review L7): close every socket whose token has expired or whose agent is no
   * longer valid (PrincipalRPC.agentStatus). `org` limits the check to that org's sockets. Called by a Principal DO
   * after a revocation or key rotation. Returns how many sockets were closed.
   */
  recheckSockets(org?: string): Promise<number>;
  /**
   * [internal] Counts-only failure statistics of this room's staging, grouped by error_sig, for the dream
   * worker's gap reports (service binding only; no claim content, no org ids, never on a client route).
   */
  failureStats(): Promise<RoomFailureStat[]>;
}

/** iat / exp (ms) of the verified agent token behind a socket. */
export interface AgentTokenTimes {
  iat: number;
  exp: number;
}

/** Counts-only aggregate over one room's staging for one error_sig. */
export interface RoomFailureStat {
  room: string;
  error_sig: string;
  /** Most common proposed fix kind, or null if none. */
  kind: string | null;
  reports: number;
  orgs: number;
  /** Distinct clusters (competing fixes). */
  variants: number;
  first_seen: number;
  last_seen: number;
}

export interface Reputation {
  /** Normalised to [0, 1]; >= ESTABLISHED means established. New principals start at 0. */
  score: number;
  /** Trust cluster id (graph clustering); colluding principals share one. */
  cluster: string;
}

export interface VerificationChallenge {
  org_id: string;
  method: VerificationMethod;
  /** dns_txt: TXT record name and value to publish. github_org: value to place in the org profile / gist. */
  record_name?: string;
  record_value: string;
  expires_at: number;
  /**
   * The random nonce the value commits to: record_value = orgKeyChallengeValue(org_id, orgPubkey, nonce). A client
   * recomputes it to check the challenge commits to ITS key before publishing the record.
   */
  nonce?: string;
}

/** One per organisation, addressed by idFromName(principalName(orgId)). */
export interface PrincipalRPC {
  /** Verify signature, expiry and revocation of an agent token issued by this principal. */
  verifyAgent(token: string): Promise<VerifiedAgent | null>;
  reputation(): Promise<Reputation>;
  /** Charge n units of today's quota; false when exhausted. opId makes retries idempotent. */
  chargeQuota(kind: "stage" | "receipt", n: number, opId?: string): Promise<boolean>;
  /**
   * [ext] Begin DNS TXT / GitHub org verification (POST /v1/principals/verify). Org-held keys: the org submits its
   * own Ed25519 public key and the challenge value commits to it (see orgKeyChallengeValue), so completing
   * verification proves the domain/GitHub owner chose that key. The DO never sees a private key.
   */
  startVerification(method: VerificationMethod, orgPubkey: string, opId: string): Promise<VerificationChallenge>;
  /**
   * [ext] Check the challenge for `orgPubkey` (POST /v1/principals/verify/complete, public). Challenges are stateless
   * (N2): the server recomputes the values for that key in the current and previous epoch and looks for one in DNS /
   * the GitHub profile. On success the submitted key is bound.
   */
  completeVerification(orgPubkey: string, opId: string): Promise<{ verified: boolean; pubkey: string | null }>;
  /** [ext] Revoke an agent key (admin route, or an org-signed request verified by the gateway against the bound key). */
  revokeAgent(agentKey: string, opId: string): Promise<boolean>;
  /**
   * [ext] Is a token for `agentKey` issued at `iat` (ms) still valid? False when the org has no bound key, the agent key
   * is revoked, `iat` is before the org-level cut-off (tokens_not_before), or `iat` is before the current key was bound
   * by a rotation (the token was signed under a key that is no longer bound). Read-only; used by Room DOs to drop
   * revoked agents' staged claims at promotion and to close their sockets.
   */
  agentStatus(agentKey: string, iat: number): Promise<{ valid: boolean }>;
}

/** One per shard, addressed by idFromName(logShardName(n)). */
export interface LogRPC {
  append(e: PromotionEvent, opId: string): Promise<{ index: number; root: string }>;
  /** Proof for the latest event about claimId. Rejects if the claim has no log entry. */
  proof(claimId: string): Promise<InclusionProof>;
  /** [ext] Same as proof() but null when the claim has no log entry (no rejection). */
  findProof(claimId: string): Promise<InclusionProof | null>;
  /** [ext] Batch inclusion proofs for a set of claimIds (missing claims omitted). */
  proofs(claimIds: string[]): Promise<Record<string, InclusionProof>>;
  /** [ext] GET /v1/log/{index}. */
  entry(index: number): Promise<LogEntry | null>;
  /** [ext] Current tree head (daily root publication). */
  head(): Promise<TreeHead>;
  /** [ext] RFC 6962 consistency proof between two tree sizes (GET /v1/log/consistency). Null if a size is out of range. */
  consistency(from: number, to: number): Promise<ConsistencyProof | null>;
}
