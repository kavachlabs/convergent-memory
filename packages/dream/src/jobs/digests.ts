/** Job 5: precompute digests for hot rooms so the cache is warm. */

import type { GraphStore } from "../graph/types";

/** Rooms ranked by live converged claims, then by distinct converging organisations. */
export async function selectHotRooms(store: GraphStore, limit = 50): Promise<string[]> {
  const score = new Map<string, number>();
  for (const n of await store.nodesByType("Claim", { origin: "converged" })) {
    if (n.props.state === "retired" || typeof n.props.room !== "string") continue;
    const orgs = typeof n.props.principals === "number" ? n.props.principals : 1;
    score.set(n.props.room, (score.get(n.props.room) ?? 0) + 1000 + orgs);
  }
  return [...score].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map((e) => e[0]);
}

export interface PrecomputeResult {
  warmed: string[];
  failed: { room: string; error: string }[];
}

export async function precomputeDigests(
  rooms: readonly string[],
  warm: (room: string) => Promise<void>,
  opts: { concurrency?: number } = {},
): Promise<PrecomputeResult> {
  const queue = [...new Set(rooms)];
  const result: PrecomputeResult = { warmed: [], failed: [] };
  const workers = Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, queue.length || 1)) }, async () => {
    for (let room = queue.shift(); room !== undefined; room = queue.shift()) {
      try {
        await warm(room);
        result.warmed.push(room);
      } catch (e) {
        result.failed.push({ room, error: e instanceof Error ? e.message.slice(0, 200) : "error" });
      }
    }
  });
  await Promise.all(workers);
  result.warmed.sort();
  result.failed.sort((a, b) => a.room.localeCompare(b.room));
  return result;
}
