/** Deterministic mock snapshot for local dev. Only used when the user opts in with ?mock=1, and always labelled on screen. */
import type { DashboardSnapshot, GatewayMetrics, RoomView } from "./api";

export function mockSnapshot(now: number): DashboardSnapshot & { gateway: GatewayMetrics } {
  const room = (id: string, over: Partial<RoomView>): RoomView => ({
    room: id,
    sandbox: id.startsWith("web:demo.rooms.local/"),
    digest_version: 0,
    claims: { active: 0, contested: 0, stale_reverify: 0, retired: 0 },
    receipts: { resolved: 0, failed: 0 },
    presence: { people: 0, agents: 0 },
    agents_seen_week: 0,
    recent: [],
    exposure: { digests_built: 0, entries_checked: 0, exposed: 0 },
    ...over,
  });
  const rooms: RoomView[] = [
    room("web:docs.stripe.com/api/idempotent_requests", {
      digest_version: 7,
      claims: { active: 1, contested: 0, stale_reverify: 0, retired: 1 },
      receipts: { resolved: 41, failed: 2 },
      presence: { people: 2, agents: 5 },
      agents_seen_week: 31,
      recent: [
        { claim_id: "clm_01MOCK00000000000000000001", kind: "add_header", state: "active", log_index: 4, promoted_at: now - 3_600_000 },
        { claim_id: "clm_01MOCK00000000000000000002", kind: "rename_param", state: "retired", log_index: 2, promoted_at: now - 86_400_000 },
      ],
      exposure: { digests_built: 120, entries_checked: 240, exposed: 0 },
    }),
    room("pkg:npm/@supabase/supabase-js", {
      digest_version: 3,
      claims: { active: 0, contested: 1, stale_reverify: 0, retired: 0 },
      receipts: { resolved: 8, failed: 5 },
      presence: { people: 0, agents: 3 },
      agents_seen_week: 12,
      recent: [{ claim_id: "clm_01MOCK00000000000000000003", kind: "change_default", state: "contested", log_index: 3, promoted_at: now - 7_200_000 }],
      exposure: { digests_built: 40, entries_checked: 40, exposed: 0 },
    }),
    room("web:demo.rooms.local/quickstart", {
      presence: { people: 14, agents: 22 },
      agents_seen_week: 61,
      exposure: { digests_built: 505, entries_checked: 0, exposed: 0 },
    }),
  ];
  const series = Array.from({ length: 24 }, (_, i) => ({
    t: now - (23 - i) * 5_000,
    lookups: 20 + ((i * 37) % 41),
    stages: (i * 7) % 9,
  }));
  return {
    generated_at: now,
    gateway: {
      scope: "isolate",
      since: now - 3_600_000,
      uptime_ms: 3_600_000,
      counters: {
        digest_requests: 1500,
        mcp_lookups: 57,
        digest_cache_hit: 1402,
        digest_cache_miss: 98,
        digest_not_modified: 310,
        stage_accepted: 42,
        stage_rejected: 6,
        receipts_accepted: 77,
        ws_tickets: 64,
        auth_failures: 9,
        verify_rate_limited: 3,
        quota_exceeded: 4,
      },
      cache_hit_rate: 1402 / 1500,
    },
    rooms,
    series,
  };
}
