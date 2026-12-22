/** Pure derivations over a DashboardSnapshot. */
import type { DashboardSnapshot, RoomView } from "./api";

/**
 * "Exposed" is a checked invariant, computed server-side: every time a Room DO builds a digest it re-checks
 * each entry against its promoted table and counts any entry whose claim_id is not an active promoted
 * claim (such entries are withheld, not served). This sums those counts. It should always read 0.
 */
export function computeExposed(rooms: readonly RoomView[]): number {
  return rooms.reduce((n, r) => n + r.exposure.exposed, 0);
}

/** Digest entries checked by the invariant (context for "exposed: 0"). */
export function entriesChecked(rooms: readonly RoomView[]): number {
  return rooms.reduce((n, r) => n + r.exposure.entries_checked, 0);
}

export function counter(s: DashboardSnapshot, name: string): number {
  return s.gateway?.counters[name] ?? 0;
}

export function lookupsServed(s: DashboardSnapshot): number {
  return counter(s, "digest_requests") + counter(s, "mcp_lookups");
}

/** Claims that ever promoted in these rooms (any state; promotion is append-only). */
export function promotedCount(rooms: readonly RoomView[]): number {
  return rooms.reduce((n, r) => n + r.claims.active + r.claims.contested + r.claims.stale_reverify + r.claims.retired, 0);
}

/** Rooms sorted by active claims (desc), ties by room id. Optionally filtered by sandbox flag. */
export function roomsByActive(rooms: readonly RoomView[], sandbox?: boolean): RoomView[] {
  return rooms
    .filter((r) => sandbox === undefined || r.sandbox === sandbox)
    .sort((a, b) => b.claims.active - a.claims.active || a.room.localeCompare(b.room));
}
