/**
 * In-memory counters, per isolate / process (they reset when the isolate is recycled and are not summed across
 * nodes: the dashboard should scrape each gateway and add).
 *
 * GET /v1/metrics returns MetricsSnapshot:
 * {
 *   "scope": "isolate",
 *   "since": <ms epoch when this isolate started counting>,
 *   "uptime_ms": number,
 *   "counters": { "<name>": number, ... },          // names in COUNTERS below; absent = 0
 *   "cache_hit_rate": number | null,                // digest_cache_hit / (hit + miss); null if no digest reads
 * }
 *
 * OPERATOR ONLY: GET /v1/metrics needs `Authorization: Bearer <ADMIN_TOKEN>` (404 when unset). It carries
 * `stage_accepted`, whose timing would reveal when someone staged, so it is never public. There is no per-room
 * list of recently read rooms: the gateway does not record which rooms are read. Public views are
 * GET /v1/rooms/{roomId}/status and /digest (allowlisted rooms only); per-room staged counts are not exposed
 * anywhere (spec section 6 rule 1).
 */

export const COUNTERS = [
  "requests",
  "auth_failures",
  "quota_exceeded",
  "bad_requests",
  "digest_requests",
  "digest_cache_hit",
  "digest_cache_miss",
  "stage_accepted",
  "stage_rejected",
  "receipt_batches",
  "receipts_accepted",
  "ws_upgrades",
  "ws_reconnects",
  "log_reads",
  "verify_started",
  "verify_rate_limited",
  "ws_tickets",
  "digest_not_modified",
  "status_requests",
  "mcp_requests",
  "mcp_lookups",
  "do_rpc_retries",
  "internal_errors",
] as const;
export type CounterName = (typeof COUNTERS)[number];

export interface MetricsSnapshot {
  scope: "isolate";
  since: number;
  uptime_ms: number;
  counters: Partial<Record<CounterName, number>>;
  cache_hit_rate: number | null;
}

class Metrics {
  private c = new Map<CounterName, number>();
  private since = Date.now();
  /** roomId -> last socket-connect time, to count reconnects (same isolate only). */
  private seenSockets = new Map<string, number>();
  inc(name: CounterName, n = 1): void {
    this.c.set(name, (this.c.get(name) ?? 0) + n);
  }

  /** Record a WebSocket upgrade; counts a reconnect when this org already connected to this room recently. */
  noteSocket(key: string, now = Date.now()): void {
    this.inc("ws_upgrades");
    const prev = this.seenSockets.get(key);
    if (prev !== undefined && now - prev < 10 * 60_000) this.inc("ws_reconnects");
    if (this.seenSockets.size > 5000) this.seenSockets.clear();
    this.seenSockets.set(key, now);
  }

  snapshot(now = Date.now()): MetricsSnapshot {
    const counters: Partial<Record<CounterName, number>> = {};
    for (const [k, v] of this.c) counters[k] = v;
    const hit = this.c.get("digest_cache_hit") ?? 0;
    const miss = this.c.get("digest_cache_miss") ?? 0;
    return {
      scope: "isolate",
      since: this.since,
      uptime_ms: now - this.since,
      counters,
      cache_hit_rate: hit + miss === 0 ? null : hit / (hit + miss),
    };
  }

  reset(): void {
    this.c.clear();
    this.seenSockets.clear();
    this.since = Date.now();
  }
}

export const metrics = new Metrics();

/** Structured JSON log line (roomId, opId, principal, outcome). Never logs tokens, claim bodies or error text. */
export interface LogFields {
  event: string;
  outcome: string;
  roomId?: string;
  opId?: string;
  principal?: string;
  status?: number;
  [k: string]: unknown;
}
export function logEvent(f: LogFields): void {
  console.log(JSON.stringify({ ts: Date.now(), ...f }));
}
