/**
 * Protocol and policy constants (spec sections 5, 6, 7, 8).
 * Policy numbers (K, ESTABLISHED, quotas, contest thresholds) are starting defaults; tune from data.
 */

export type RiskTier = 1 | 2 | 3;
/** Tiers that can ever be auto-promoted. */
export type PromotableTier = 1 | 2;

/** Distinct principals (organisations) required per cluster, by risk tier. Tier 3 never auto-promotes. */
export const K: Readonly<Record<RiskTier, number>> = Object.freeze({
  1: 3,
  2: 5,
  3: Number.POSITIVE_INFINITY,
});

/**
 * Reputation score at or above which a principal is "established" (the anchor rule, section 6 rule 4).
 * Reputation scores are normalised to [0, 1] by the Principal DO.
 */
export const ESTABLISHED = 0.5;
/**
 * Smallest reputation score at which a principal counts toward k, vendor diversity and trust-cluster diversity (H1),
 * and at which a receipt's sender counts as a trusted rater for candidate graduation (R1). Re-exported by the room
 * policy (packages/server/src/room/policy.ts), which documents it.
 */
export const COUNTED_SCORE_FLOOR = 0.01;
/** Minimum distinct model vendors (or harnesses) per cluster. */
export const MIN_VENDORS = 2;
/** Minimum distinct trust clusters per cluster. */
export const MIN_TRUST_CLUSTERS = 2;
/** after_status must be strictly below this for evidence to count as success. */
export const SUCCESS_STATUS_LT = 400;

/** WebSocket: maximum JSON frame size in bytes (UTF-8). */
export const WS_MAX_FRAME_BYTES = 4096;
/** WebSocket: clients send at most one presence frame per this interval; the room coalesces anyway. */
export const PRESENCE_MIN_INTERVAL_MS = 10_000;
/** Exact ping/pong frames for the Hibernation API auto-response (setWebSocketAutoResponse). */
export const WS_PING_FRAME = '{"type":"ping"}';
export const WS_PONG_FRAME = '{"type":"pong"}';

/** WebSocket tickets (POST .../ws-ticket) are single-use and live at most this long. */
export const WS_TICKET_TTL_MS = 60_000;

/** Agent tokens live 24 hours. */
export const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** Allowed clock skew when checking token iat/exp and receipt timestamps. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** Room alarm (dream tick) runs at most once every 15 minutes. */
export const ALARM_MIN_INTERVAL_MS = 15 * 60 * 1000;
/** Receipts and presence are coalesced in memory and flushed on this short timer. */
export const WRITE_FLUSH_INTERVAL_MS = 2_000;
/** Staged rows older than this are expired by the room alarm (kept out of clustering). */
export const STAGED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Client reconnect backoff bounds (jittered). */
export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;

/** Upper bounds on request batches. */
export const MAX_RECEIPTS_PER_BATCH = 100;
/** Maximum serialised size of one claim JSON (bytes). */
export const MAX_CLAIM_BYTES = 4096;
/** Receipt timestamps may be at most this old when submitted. */
export const MAX_RECEIPT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Default per-principal per-day quotas. */
export const DEFAULT_QUOTA = Object.freeze({ stage: 500, receipt: 5_000 });

/**
 * Demotion: reputation-weighted failures (within the claim's own version/env scope) at or above
 * CONTEST_FAILURE_WEIGHT, and making up at least CONTEST_FAILURE_RATIO of weighted receipts,
 * move an active claim to `contested`; at STALE_FAILURE_WEIGHT it moves to `stale_reverify`.
 */
export const CONTEST_FAILURE_WEIGHT = 2.0;
export const CONTEST_FAILURE_RATIO = 0.5;
export const STALE_FAILURE_WEIGHT = 4.0;

/** Hot room split: page write rate (staged writes per hour) above which sections get their own rooms. */
export const HOT_ROOM_WRITES_PER_HOUR = 600;

/** Deployment adapter selector (env var ADAPTER). */
export type AdapterName = "cloudflare" | "workerd";
export const ADAPTERS: readonly AdapterName[] = ["cloudflare", "workerd"];

/** Transparency log hashing: RFC 6962 style. leaf = SHA-256(0x00 || canonicalJson(event)); node = SHA-256(0x01 || l || r). */
export const LOG_LEAF_PREFIX = 0x00;
export const LOG_NODE_PREFIX = 0x01;

/** Label attached to everything rendered into agent context (section 7, serving rules). */
export const UNTRUSTED_LABEL = "untrusted_data" as const;

/**
 * Jittered exponential reconnect delay in ms for the given attempt (0-based).
 * `rand` is injectable for tests; defaults to Math.random. "Equal jitter": half fixed, half random.
 */
export function reconnectDelay(attempt: number, rand: () => number = Math.random): number {
  const a = Math.max(0, Math.min(30, Math.floor(attempt)));
  const cap = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** a);
  const d = cap / 2 + rand() * (cap / 2);
  return Math.max(RECONNECT_MIN_MS, Math.min(RECONNECT_MAX_MS, Math.round(d)));
}
