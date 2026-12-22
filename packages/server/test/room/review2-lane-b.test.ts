/**
 * Fix round 2 (docs/REVIEW-2.md), lane B, room side:
 *  - N6: reputations first, agentStatus only for members of counted orgs (earliest per org, stop at the first valid
 *    one); zero-reputation orgs do not make a cluster "nearly ready"; the socket poll is hourly.
 *  - N8: served range = k-of-n coverage over counted orgs; a cluster with no acceptable range is closed.
 *  - N3: a read of a never-written room creates no schema; the first write migrates.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { INTERNAL_HEADERS, opId, type Claim, type PromotionRecord } from "@cm/shared";
import { describe, expect, it, vi } from "vitest";
import type { RoomDO } from "../../src/room/RoomDO";
import { SOCKET_CHECK_INTERVAL_MS } from "../../src/room/RoomDO";
import { SCHEMA_VERSION } from "../../src/room/schema";
import { coverRanges, intersectRanges, representatives, type Member } from "../../src/room/policy";
import { addHeaderClaim, agentKey, fakeDeps, freshRoom, install, signed, sql, stageAll, type FakeDeps } from "./helpers";

vi.mock("../../src/adapters/cache", () => ({ purgeDigest: vi.fn(async () => {}) }));
vi.mock("../../src/adapters/events", () => ({ emitEvent: vi.fn(async () => {}), emitReceipts: vi.fn(async () => {}) }));

const tick = () => new Promise((r) => setTimeout(r, 3));

async function room(setup?: (f: FakeDeps) => void) {
  const r = freshRoom();
  const f = fakeDeps();
  setup?.(f);
  const repCalls: string[] = [];
  const inner = f.deps.reputation;
  f.deps.reputation = (org) => {
    repCalls.push(org);
    return inner(org);
  };
  await install(r.stub, f);
  return { ...r, f, repCalls };
}

const nearReady = (stub: DurableObjectStub<RoomDO>) =>
  runInDurableObject(stub, (i: RoomDO) => (i as unknown as { nearReady: number }).nearReady);

// ---------------------------------------------------------------------------------------------
// N6
// ---------------------------------------------------------------------------------------------

describe("N6: promotion checks do not amplify Sybil stages into agentStatus RPCs", () => {
  it("three zero-reputation orgs with a fresh agent key per claim: no agentStatus calls, one reputation lookup per org, not nearly ready", async () => {
    const { roomId, stub, f, repCalls } = await room((f) => {
      for (const o of ["gh:s1", "gh:s2", "gh:s3"]) f.reps.set(o, { score: 0, cluster: "c-" + o.slice(3) });
    });
    const vendors = ["anthropic", "openai", "google"];
    for (let i = 0; i < 10; i++)
      for (let j = 0; j < 3; j++) await stub.stage(signed(addHeaderClaim(roomId), `gh:s${j + 1}`, vendors[j]!), opId());
    await runDurableObjectAlarm(stub);
    expect(f.statusCalls).toHaveLength(0);
    expect(repCalls.sort()).toEqual(["gh:s1", "gh:s2", "gh:s3"]);
    expect(await nearReady(stub)).toBe(0);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("only counted orgs are checked, earliest member first, stopping at the first valid one", async () => {
    const { roomId, stub, f } = await room((f) => f.reps.set("gh:sybil", { score: 0, cluster: "c-sybil" }));
    const aKeys = [agentKey(), agentKey(), agentKey()];
    for (const k of aKeys) {
      await stub.stage(signed(addHeaderClaim(roomId), "gh:org-a", "anthropic", "claude-code", k), opId());
      await tick();
    }
    for (let i = 0; i < 5; i++) await stub.stage(signed(addHeaderClaim(roomId), "gh:sybil", "google"), opId());
    await stageAll(stub, roomId, [
      ["gh:org-b", "openai"],
      ["gh:org-c", "anthropic"],
    ]);
    f.revoked.add(aKeys[0]!); // org-a's earliest agent was revoked: its second claim stands in, the third is never checked
    await runDurableObjectAlarm(stub);
    // N1 (lane A): once the cluster actually promotes, each uncounted org gets ONE bounded candidate check (its earliest
    // member; at most 3 per org and 32 orgs per promotion). Never during the readiness checks themselves.
    expect(f.statusCalls.map((c) => c.org).filter((o) => o === "gh:sybil")).toHaveLength(1);
    expect(f.statusCalls.filter((c) => c.org === "gh:org-a").map((c) => c.agentKey)).toEqual([aKeys[0], aKeys[1]]);
    expect(f.statusCalls).toHaveLength(5);
    const ev = f.log[0] as PromotionRecord;
    expect(ev.principals).toEqual(["gh:org-a", "gh:org-b", "gh:org-c"]);
    expect(ev.contributions.find((c) => c.org === "gh:org-a")!.agent_key).toBe(aKeys[1]);
  });

  it("a cluster with k counted orgs that still lacks something (vendor diversity) is nearly ready", async () => {
    const { roomId, stub } = await room();
    await stageAll(stub, roomId, [
      ["gh:org-a", "anthropic"],
      ["gh:org-b", "anthropic"],
      ["gh:org-c", "anthropic"],
    ]);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect(await nearReady(stub)).toBe(0); // fails the cheap vendor check: no RPC at all
    // Three counted orgs, two vendors, but no established (anchor) org: k orgs count, so it is nearly ready.
    const r3 = await room((f) => {
      for (const o of ["gh:org-a", "gh:org-b", "gh:org-c"]) f.reps.set(o, { score: 0.2, cluster: "c-" + o.slice(7) });
    });
    await stageAll(r3.stub, r3.roomId, [
      ["gh:org-a", "anthropic"],
      ["gh:org-b", "openai"],
      ["gh:org-c", "anthropic"],
    ]);
    await runDurableObjectAlarm(r3.stub);
    expect((await r3.stub.digest()).claims).toHaveLength(0);
    expect(await nearReady(r3.stub)).toBe(1);
  });

  it("the socket re-check poll is hourly: a socket arms the alarm at most an hour out", async () => {
    expect(SOCKET_CHECK_INTERVAL_MS).toBe(60 * 60 * 1000);
    const { stub } = await room();
    const key = agentKey();
    const t0 = Date.now();
    const res = await stub.fetch("https://room.internal/ws", {
      headers: {
        Upgrade: "websocket",
        [INTERNAL_HEADERS.verifiedOrg]: "gh:org-a",
        [INTERNAL_HEADERS.verifiedHarness]: "claude-code",
        [INTERNAL_HEADERS.verifiedVendor]: "anthropic",
        [INTERNAL_HEADERS.verifiedAgentKey]: key,
        [INTERNAL_HEADERS.verifiedIat]: String(t0 - 1000),
        [INTERNAL_HEADERS.verifiedExp]: String(t0 + 20 * 3600_000),
      },
    });
    expect(res.status).toBe(101);
    res.webSocket!.accept();
    const at = await runInDurableObject(stub, (_i, s) => s.storage.getAlarm());
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThan(t0 + 30 * 60 * 1000);
    expect(at!).toBeLessThanOrEqual(Date.now() + SOCKET_CHECK_INTERVAL_MS);
    res.webSocket!.close(1000);
  });
});

// ---------------------------------------------------------------------------------------------
// N8
// ---------------------------------------------------------------------------------------------

describe("N8: k-of-n range coverage", () => {
  it("coverRanges", () => {
    // One org at a single version cannot pin the range covered by k others.
    expect(coverRanges([">=5.0.0 <6", ">=5.0.0 <6", ">=5.0.0 <6", "5.0.0"], 3)).toBe(">=5.0.0 <6.0.0");
    // k = n is the intersection unless a single griefer point-pin narrows wider ranges (R6).
    for (const rs of [["^5", ">=5.2.0"], ["1.x || 3.x", ">=1.5.0"], ["<2", ">=3"]])
      expect(coverRanges(rs, rs.length)).toBe(intersectRanges(rs));
    expect(coverRanges(["5.1.0", "^5"], 2)).toBe(">=5.0.0 <6.0.0");
    expect(coverRanges([">=5.0.0 <6", ">=5.0.0 <6", "5.0.0"], 3)).toBe(">=5.0.0 <6.0.0");
    expect(coverRanges(["5.0.0", "5.0.0", "5.0.0"], 3)).toBe("5.0.0");
    // Touching pieces merge; a shared endpoint is a single version.
    expect(coverRanges(["<2", ">=2"], 1)).toBe("*");
    expect(coverRanges([">=1.0.0 <=2.0.0", ">=2.0.0 <3"], 2)).toBe("2.0.0");
    expect(coverRanges(["^1", "^1", "^2", "^2"], 2)).toBe(">=1.0.0 <3.0.0");
    expect(coverRanges(["^1", "^1", "^3", "^3"], 2)).toBe(">=1.0.0 <2.0.0 || >=3.0.0 <4.0.0");
    expect(coverRanges(["^1"], 2)).toBeNull();
    expect(coverRanges(["latest", "^1"], 1)).toBeNull();
  });

  it("pairwise overlap with an empty common intersection: no k-covered version", () => {
    const a = "0.x || 2.x";
    const b = ">=0.5.0 <2.5.0";
    const c = "~1.2.0 || >=2.8.0 <3";
    expect(intersectRanges([a, b, c])).toBeNull();
    expect(coverRanges([a, b, c], 3)).toBeNull();
    expect(coverRanges([a, b], 2)).toBe(">=0.5.0 <1.0.0 || >=2.0.0 <2.5.0");
  });

  it("representatives serve the k-covered range, not the intersection", () => {
    const m = (principal: string, version_range: string, created_at: number): Member => ({
      claim_id: "clm_" + principal,
      principal,
      model_vendor: "v",
      harness: "h",
      agent_key: "k",
      sig: "s",
      evidence: { before_status: 400, after_status: 200 },
      section_hash: "s",
      version_range,
      source_ref: null,
      created_at,
    });
    const members = [m("dust", "5.0.0", 0), m("a", ">=5.0.0 <6", 1), m("b", ">=5.0.0 <6", 2), m("c", ">=5.0.0 <6", 3)];
    expect(representatives({ members, anchors: ["a"] }, 3)!.version_range).toBe(">=5.0.0 <6.0.0");
  });

  it("a dust-score counted org cannot pin the served range to one version", async () => {
    const { roomId, stub } = await room((f) => f.reps.set("gh:dust", { score: 0.02, cluster: "c-dust" }));
    await stub.stage(signed(addHeaderClaim(roomId, { version_range: "5.0.0" }), "gh:dust", "google"), opId());
    await tick();
    await stageAll(stub, roomId, [
      ["gh:org-a", "anthropic"],
      ["gh:org-b", "openai"],
      ["gh:org-c", "anthropic"],
    ]);
    await runDurableObjectAlarm(stub);
    const d = await stub.digest();
    expect(d.claims).toHaveLength(1);
    expect(d.claims[0]!.version_range).toBe(">=5.0.0 <6.0.0");
    expect(d.claims[0]!.principals).toBe(4);
  });

  it("R6: a cluster with null coverage stays open until TTL so a 4th honest org can rescue it", async () => {
    const { roomId, stub, f } = await room();
    const ranges = ["0.x || 2.x", ">=0.5.0 <2.5.0", "~1.2.0 || >=2.8.0 <3"];
    const parts: Array<[string, string]> = [
      ["gh:org-a", "anthropic"],
      ["gh:org-b", "openai"],
      ["gh:org-c", "anthropic"],
    ];
    for (let i = 0; i < 3; i++)
      await stub.stage(signed(addHeaderClaim(roomId, { version_range: ranges[i]! }), parts[i]![0], parts[i]![1]), opId());
    const [first] = await sql<{ n: number }>(stub, "SELECT COUNT(DISTINCT cluster_id) AS n FROM staged");
    expect(first!.n).toBe(1); // pairwise overlap: one cluster (clique rule)
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    const openClusters = await sql<{ cluster_id: string; closed_at: number | null; dirty: number }>(
      stub,
      "SELECT cluster_id, closed_at, dirty FROM clusters",
    );
    expect(openClusters).toHaveLength(1);
    expect(openClusters[0]!.closed_at).toBeNull();
    expect(await nearReady(stub)).toBe(1);

    // A 4th honest org overlapping every member rescues the cluster via k-of-4 coverage!
    const rescuer = addHeaderClaim(roomId, { version_range: ">=0.5.0 <2.5.0" });
    await stub.stage(signed(rescuer, "gh:org-d", "google"), opId());
    await runDurableObjectAlarm(stub);
    const d = await stub.digest();
    expect(d.claims).toHaveLength(1);
    expect(d.claims[0]!.cluster_id).toBe(openClusters[0]!.cluster_id);
    expect((f.log[0] as PromotionRecord).principals).toEqual(["gh:org-a", "gh:org-b", "gh:org-c", "gh:org-d"]);
  });
});

// ---------------------------------------------------------------------------------------------
// N3
// ---------------------------------------------------------------------------------------------

const userTables = (stub: DurableObjectStub<RoomDO>) =>
  runInDurableObject(stub, (_i, s) =>
    s.storage.sql
      .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`)
      .toArray()
      .map((r) => r.name),
  );

describe("N3: reads of a never-written room write nothing", () => {
  it("digest / status / metrics / failureStats answer empty without creating the schema; the first write migrates", async () => {
    const { roomId, stub } = freshRoom();
    expect(await stub.digest()).toEqual({ room: roomId, digest_version: 0, generated_at: 0, claims: [] });
    expect(await stub.status()).toEqual({ room: roomId, agents_seen_week: 0, active_claims: 0 });
    const m = await stub.metrics();
    expect(m).toMatchObject({ room: roomId, digest_version: 0, claims: { active: 0 }, recent: [] });
    expect(await stub.failureStats()).toEqual([]);
    expect(await userTables(stub)).toEqual([]);
    expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBeNull();

    const f = fakeDeps();
    await install(stub, f);
    expect(await stub.stage(signed(addHeaderClaim(roomId), "gh:org-a", "anthropic"), opId())).toEqual({ accepted: true });
    expect(await userTables(stub)).toContain("staged");
    expect((await sql<{ v: string }>(stub, "SELECT v FROM meta WHERE k = 'schema_version'"))[0]!.v).toBe(String(SCHEMA_VERSION));
    expect((await stub.status()).active_claims).toBe(0);
  });
});
