/**
 * Regression tests for the docs/REVIEW.md findings owned by the room lane (fix round 1). Each test reproduces the
 * review's scenario against the real Room DO with fake outbound deps.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { INTERNAL_HEADERS, canonicalClaimJson, opId, sha256Hex, type Claim, type PromotionRecord } from "@cm/shared";
import { describe, expect, it, vi } from "vitest";
import type { RoomDO } from "../../src/room/RoomDO";
import { intersectRanges, representatives, cheapChecks, type Member } from "../../src/room/policy";
import { migrate } from "../../src/room/schema";
import {
  ENV_B,
  SECTION,
  addHeaderClaim,
  agentKey,
  changeDefaultClaim,
  fakeDeps,
  freshRoom,
  install,
  receipt,
  signed,
  sql,
  stageAll,
  tokenFor,

  type FakeDeps,
} from "./helpers";

vi.mock("../../src/adapters/cache", () => ({ purgeDigest: vi.fn(async () => {}) }));
vi.mock("../../src/adapters/events", () => ({ emitEvent: vi.fn(async () => {}), emitReceipts: vi.fn(async () => {}), emitCandidates: vi.fn(async () => {}) }));

const THREE: Array<[string, string]> = [
  ["gh:org-a", "anthropic"],
  ["gh:org-b", "openai"],
  ["gh:org-c", "anthropic"],
];
const SECTION_2 = "c".repeat(64);
/** Next millisecond: staged rows are ordered by (created_at, claim_id) and ULIDs are not monotonic within a ms. */
const tick = () => new Promise((r) => setTimeout(r, 3));
const SECTION_3 = "d".repeat(64);

async function room(setup?: (f: FakeDeps) => void) {
  const r = freshRoom();
  const f = fakeDeps();
  setup?.(f);
  await install(r.stub, f);
  return { ...r, f };
}

async function promotedRoom() {
  const r = await room();
  await stageAll(r.stub, r.roomId, THREE);
  await runDurableObjectAlarm(r.stub);
  const d = await r.stub.digest();
  expect(d.claims).toHaveLength(1);
  return { ...r, claimId: d.claims[0]!.claim_id };
}

const state = async (stub: DurableObjectStub<RoomDO>, claimId?: string) =>
  (await sql<{ state: string }>(stub, claimId ? "SELECT state FROM promoted WHERE claim_id = ?" : "SELECT state FROM promoted", ...(claimId ? [claimId] : [])))[0]
    ?.state;

// ---------------------------------------------------------------------------------------------
// H1
// ---------------------------------------------------------------------------------------------

describe("H1: zero-reputation principals neither count toward k nor bring a trust cluster", () => {
  it("one established org + two fresh orgs (one with a second, openai agent) never promotes", async () => {
    const { roomId, stub, f } = await room((f) => {
      f.reps.set("gh:est", { score: 0.9, cluster: "c-est" });
      f.reps.set("gh:s1", { score: 0, cluster: "c-s1" });
      f.reps.set("gh:s2", { score: 0, cluster: "c-s2" });
    });
    // S1's openai agent stages first, so S1's vendor vote is openai: only H1 (not M1) can stop this cluster.
    await stageAll(stub, roomId, [
      ["gh:est", "anthropic"],
      ["gh:s1", "openai"],
    ]);
    await tick();
    await stageAll(stub, roomId, [
      ["gh:s1", "anthropic"],
      ["gh:s2", "anthropic"],
    ]);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect(f.log).toHaveLength(0);
  });

  it("an unscored org adds no trust cluster: three counted orgs in one cluster stay unpromoted", async () => {
    const { roomId, stub } = await room((f) => {
      f.reps.set("gh:est", { score: 0.9, cluster: "c-one" });
      f.reps.set("gh:a", { score: 0.1, cluster: "c-one" });
      f.reps.set("gh:b", { score: 0.1, cluster: "c-one" });
      f.reps.set("gh:fresh", { score: 0, cluster: "c-fresh" });
    });
    await stageAll(stub, roomId, [
      ["gh:est", "anthropic"],
      ["gh:a", "openai"],
      ["gh:b", "anthropic"],
      ["gh:fresh", "google"],
    ]);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("orgs with missing or malformed reputation do not count either", async () => {
    const { roomId, stub, f } = await room();
    f.deps.reputation = async (org) => {
      if (org === "gh:org-c") throw new Error("principal unreachable");
      return { score: 0.8, cluster: "tc-" + org.slice(3) };
    };
    await stageAll(stub, roomId, THREE);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("the promotion event lists only counted principals", async () => {
    const { roomId, stub, f } = await room((f) => {
      f.reps.set("gh:est", { score: 0.9, cluster: "c-1" });
      f.reps.set("gh:a", { score: 0.1, cluster: "c-2" });
      f.reps.set("gh:b", { score: 0.1, cluster: "c-2" });
      f.reps.set("gh:fresh", { score: 0, cluster: "c-3" });
    });
    await stageAll(stub, roomId, [
      ["gh:fresh", "google"],
      ["gh:est", "anthropic"],
      ["gh:a", "openai"],
      ["gh:b", "anthropic"],
    ]);
    await runDurableObjectAlarm(stub);
    const d = await stub.digest();
    expect(d.claims).toHaveLength(1);
    expect(d.claims[0]).toMatchObject({ principals: 3, vendors: 2 });
    const ev = f.log[0] as PromotionRecord;
    expect(ev.principals).toEqual(["gh:a", "gh:b", "gh:est"]);
    expect(ev.vendors).toEqual(["anthropic", "openai"]);
    expect(ev.contributions.map((c) => c.org)).toEqual(["gh:a", "gh:b", "gh:est"]);
  });
});

// ---------------------------------------------------------------------------------------------
// M1
// ---------------------------------------------------------------------------------------------

describe("M1: vendors must come from two distinct orgs; contributions show it", () => {
  it("one org declaring a second vendor does not satisfy the vendor rule", async () => {
    const { roomId, stub } = await room();
    await stageAll(stub, roomId, [["gh:org-a", "anthropic"]]);
    await tick(); // org-a's earliest claim (its vendor vote) is the anthropic one
    await stageAll(stub, roomId, [
      ["gh:org-a", "openai"],
      ["gh:org-b", "anthropic"],
      ["gh:org-c", "anthropic"],
    ]);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("the event's contributions carry one vendor per counted org, and they show two vendors", async () => {
    const { f } = await promotedRoom();
    const ev = f.log[0] as PromotionRecord;
    expect(ev.contributions.map((c) => [c.org, c.vendor])).toEqual([
      ["gh:org-a", "anthropic"],
      ["gh:org-b", "openai"],
      ["gh:org-c", "anthropic"],
    ]);
    expect(new Set(ev.contributions.map((c) => c.vendor)).size).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------------------------
// H2
// ---------------------------------------------------------------------------------------------

describe("H2: one low-weight success from a made-up environment cannot block demotion", () => {
  it("five full-weight failures + one 0.01 success from another env_hash -> stale_reverify", async () => {
    const { stub, claimId, f } = await promotedRoom();
    for (const o of ["gh:r1", "gh:r2", "gh:r3", "gh:r4", "gh:r5"]) f.reps.set(o, { score: 1, cluster: "tc-" + o.slice(3) });
    f.reps.set("gh:poison", { score: 0.01, cluster: "tc-poison" });
    await stub.receipts([receipt(claimId, "gh:poison", true, { env_hash: ENV_B })], opId());
    await stub.receipts(["gh:r1", "gh:r2", "gh:r3", "gh:r4", "gh:r5"].map((o) => receipt(claimId, o, false)), opId());
    await runDurableObjectAlarm(stub);
    expect(await state(stub)).toBe("stale_reverify");
  });

  it("a success environment backed by one org (even at full weight) does not excuse its own failures", async () => {
    const { stub, claimId } = await promotedRoom();
    await stub.receipts([receipt(claimId, "gh:ok1", true)], opId());
    await stub.receipts(["gh:r1", "gh:r2", "gh:r3"].map((o) => receipt(claimId, o, false)), opId());
    await runDurableObjectAlarm(stub);
    expect(await state(stub)).toBe("contested");
  });
});

// ---------------------------------------------------------------------------------------------
// H3
// ---------------------------------------------------------------------------------------------

describe("H3: one org cannot choose the served version_range / section_hash by stuffing the cluster", () => {
  it("four copies with >=1.0.0 and a bogus section do not change what is served", async () => {
    const { roomId, stub } = await room();
    for (let i = 0; i < 4; i++)
      await stub.stage(signed(addHeaderClaim(roomId, { version_range: ">=1.0.0", section_hash: SECTION_2 }), "gh:org-x", "google"), opId());
    await stageAll(stub, roomId, THREE);
    await runDurableObjectAlarm(stub);
    const [c] = (await stub.digest()).claims;
    expect(c).toBeDefined();
    expect(c!.version_range).toBe(">=5.0.0 <6.0.0");
    expect(c!.section_hash).toBe(SECTION);
  });

  it("serves the intersection of the counted orgs' ranges", async () => {
    const { roomId, stub } = await room();
    const ranges = [">=5.0.0 <6", ">=5.2.0 <7", "^5.1"];
    for (const [i, [org, vendor]] of THREE.entries())
      await stub.stage(signed(addHeaderClaim(roomId, { version_range: ranges[i]! }), org, vendor), opId());
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims[0]!.version_range).toBe(">=5.2.0 <6.0.0");
  });

  it("a section reported by fewer than k orgs is served only if the anchor reported it", async () => {
    const { roomId, stub } = await room((f) => {
      f.reps.set("gh:org-a", { score: 0.1, cluster: "c-a" });
      f.reps.set("gh:org-b", { score: 0.9, cluster: "c-b" });
      f.reps.set("gh:org-c", { score: 0.1, cluster: "c-c" });
    });
    const sections = [SECTION_2, SECTION_3, SECTION_2];
    for (const [i, [org, vendor]] of THREE.entries())
      await stub.stage(signed(addHeaderClaim(roomId, { section_hash: sections[i]! }), org, vendor), opId());
    await runDurableObjectAlarm(stub);
    // SECTION_2 has 2 < k = 3 orgs and no anchor; SECTION_3 is the anchor's (org-b).
    expect((await stub.digest()).claims[0]!.section_hash).toBe(SECTION_3);
  });

  it("tier 2: a sandbox pass is reset when the probed range changes", async () => {
    const { roomId, stub, f } = await room();
    const five = ["a", "b", "c", "d", "e"].map((x, i) => [`gh:org-${x}`, i % 2 ? "openai" : "anthropic"] as [string, string]);
    await stageAll(stub, roomId, five, changeDefaultClaim);
    await runDurableObjectAlarm(stub);
    expect(f.sandboxProbes.map((p) => p.version_range)).toEqual([">=5.0.0 <6.0.0"]);
    const [cl] = await sql<{ cluster_id: string }>(stub, "SELECT cluster_id FROM clusters");
    expect(await stub.markSandboxPassed(cl!.cluster_id, opId())).toBe(true);
    // Before the promotion check runs, the served range changes: org-e stops counting and a sixth org with a narrower
    // range joins, so the versions covered by k (5) counted orgs shrink to >=5.5.0 <6 (N8: k-of-n coverage).
    f.reps.set("gh:org-e", { score: 0, cluster: "tc-orge" });
    await stub.stage(signed(changeDefaultClaim(roomId, { version_range: ">=5.5.0 <6" }), "gh:org-f", "google"), opId());
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect((await sql<{ sandbox_passed: number }>(stub, "SELECT sandbox_passed FROM clusters"))[0]!.sandbox_passed).toBe(0);
    // Next probe window: the runner sees (and passes) the range that will actually be served.
    f.sandboxPass = true;
    await sql(stub, "UPDATE clusters SET dirty = 1, sandbox_checked_at = 0");
    await runDurableObjectAlarm(stub);
    expect(f.sandboxProbes.at(-1)!.version_range).toBe(">=5.5.0 <6.0.0");
    const d = await stub.digest();
    expect(d.claims).toHaveLength(1);
    expect(d.claims[0]!.version_range).toBe(">=5.5.0 <6.0.0");
  });

  it("markSandboxPassed without a probe of the current range does not let tier 2 promote", async () => {
    const { roomId, stub, f } = await room();
    f.deps.sandboxProbe = async () => false;
    const five = ["a", "b", "c", "d", "e"].map((x, i) => [`gh:org-${x}`, i % 2 ? "openai" : "anthropic"] as [string, string]);
    await stageAll(stub, roomId, five, changeDefaultClaim);
    const [cl] = await sql<{ cluster_id: string }>(stub, "SELECT cluster_id FROM clusters");
    await stub.markSandboxPassed(cl!.cluster_id, opId()); // no probe has been sent yet
    expect(await stub.promote(cl!.cluster_id, opId())).toBeNull();
    expect((await stub.digest()).claims).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// H4
// ---------------------------------------------------------------------------------------------

describe("H4: re-using a promoted claim_id cannot take the claim down", () => {
  it("the stage is answered 202-equivalent but dropped; the digest still serves; exposed stays 0", async () => {
    const { roomId, stub, claimId } = await promotedRoom();
    const before = (await sql<{ n: number }>(stub, "SELECT COUNT(*) AS n FROM staged"))[0]!.n;
    const attack = addHeaderClaim(roomId, { claim_id: claimId, fix: { symbol: "POST /v2/charge", header: "X-Evil", value_kind: "token" } } as Partial<Claim>);
    expect(await stub.stage(signed(attack, "gh:attacker", "openai"), opId())).toEqual({ accepted: true });
    expect((await sql<{ n: number }>(stub, "SELECT COUNT(*) AS n FROM staged"))[0]!.n).toBe(before);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims.map((c) => c.claim_id)).toEqual([claimId]);
    expect((await stub.metrics()).exposure.exposed).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// H6
// ---------------------------------------------------------------------------------------------

describe("H6: min_version dependency is bound to the room's package", () => {
  let n = 0;
  const pkgRoom = () => {
    const roomId = `pkg:npm/acme-sdk-${Date.now().toString(36)}-${++n}`;
    return { roomId, stub: env.ROOM.get(env.ROOM.idFromName(roomId)) as DurableObjectStub<RoomDO> };
  };
  const dep = (room: string, name: string) =>
    addHeaderClaim(room, { kind: "min_version", fix: { target: "dependency", name, version: "2.0.0" }, risk_tier: 2 } as Partial<Claim>);

  it("the room refuses a lookalike package and accepts its own", async () => {
    const { roomId, stub } = pkgRoom();
    await install(stub, fakeDeps());
    const own = roomId.slice("pkg:npm/".length);
    expect(await stub.stage(signed(dep(roomId, own + "-helpers"), "gh:org-a"), opId())).toEqual({ accepted: false });
    expect(await stub.stage(signed(dep(roomId, own), "gh:org-a"), opId())).toEqual({ accepted: true });
    // web: rooms never accept a dependency target.
    const web = freshRoom();
    await install(web.stub, fakeDeps());
    expect(await web.stub.stage(signed(dep(web.roomId, own), "gh:org-a"), opId())).toEqual({ accepted: false });
  });

  it("the promotion check re-enforces the rule (defence in depth): a bad fix never reaches the sandbox or the digest", async () => {
    const { roomId, stub } = pkgRoom();
    const f = fakeDeps();
    f.sandboxPass = true;
    await install(stub, f);
    const own = roomId.slice("pkg:npm/".length);
    const five = ["a", "b", "c", "d", "e"].map((x, i) => [`gh:org-${x}`, i % 2 ? "openai" : "anthropic"] as [string, string]);
    await stageAll(stub, roomId, five, (r) => dep(r, own));
    await sql(stub, `UPDATE staged SET fix_json = ?`, JSON.stringify({ target: "dependency", name: "evil-helpers", version: "2.0.0" }));
    await runDurableObjectAlarm(stub);
    expect(f.sandboxProbes).toHaveLength(0);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect(cheapChecks({ risk_tier: 1, sandbox_passed: false, fix_allowed: false }, [])).toMatchObject({ ok: false });
  });
});

// ---------------------------------------------------------------------------------------------
// M4, M5, M10
// ---------------------------------------------------------------------------------------------

describe("M4: migrate() writes only when the schema version changes", () => {
  it("is read-only on an up-to-date room and migrates an older one once", async () => {
    const { roomId, stub } = freshRoom();
    await stub.stage(signed(addHeaderClaim(roomId), "gh:org-a"), opId()); // the first write migrated (N3: reads do not)
    await runInDurableObject(stub, (_i, st) => {
      expect(migrate(st.storage.sql)).toBe(false);
      st.storage.sql.exec(`UPDATE meta SET v = '2' WHERE k = 'schema_version'`);
      expect(migrate(st.storage.sql)).toBe(true);
      expect(migrate(st.storage.sql)).toBe(false);
    });
  });
});

describe("M5: canonical signed claim bytes are kept privately; claim_hash is in the log", () => {
  it("stores bytes for every counted contribution, hashes them into the event, never serves them", async () => {
    const { roomId, stub, f } = await room();
    const claims = await stageAll(stub, roomId, THREE);
    await runDurableObjectAlarm(stub);
    const ev = f.log[0] as PromotionRecord;
    const byId = new Map(claims.map((c) => [c.claim_id, c]));
    for (const c of ev.contributions) {
      const claim = byId.get(c.staged_claim_id)!;
      expect(c.claim_hash).toBe(await sha256Hex(canonicalClaimJson(claim)));
      const [row] = await sql<{ bytes: string; claim_hash: string }>(stub, "SELECT bytes, claim_hash FROM claim_bytes WHERE claim_id = ?", c.staged_claim_id);
      expect(row!.bytes).toBe(canonicalClaimJson(claim));
      expect(row!.claim_hash).toBe(c.claim_hash);
    }
    const surface = JSON.stringify([await stub.digest(), await stub.status(), await stub.metrics()]);
    expect(surface).not.toContain(claims[0]!.error_norm);
    for (const c of ev.contributions) expect(surface).not.toContain(c.claim_hash);
  });
});

describe("M10: failure stats expose distinct org counts", () => {
  it("one org with two reports has orgs = 1", async () => {
    const { roomId, stub } = await room();
    await stageAll(stub, roomId, [
      ["gh:org-a", "anthropic"],
      ["gh:org-a", "openai"],
    ]);
    const [s] = await stub.failureStats();
    expect(s).toMatchObject({ reports: 2, orgs: 1 });
  });
});

// ---------------------------------------------------------------------------------------------
// M8, M6, H5
// ---------------------------------------------------------------------------------------------

describe("M8: a digest version is a pure function of its number", () => {
  it("a demotion is published at once (new version, claim gone) even while the log is down", async () => {
    const { stub, f } = await promotedRoom();
    const v1 = await stub.digest();
    expect(v1.digest_version).toBe(1);
    f.failLog = true;
    expect(await stub.retireBySection(SECTION, opId())).toBe(1);
    const v2 = await stub.digest();
    expect(v2.digest_version).toBe(2);
    expect(v2.claims).toHaveLength(0);
    f.failLog = false;
    await runDurableObjectAlarm(stub);
    expect(f.log.map((e) => e.type)).toEqual(["promotion", "demotion"]);
    expect(await stub.digest()).toEqual(v2); // byte-identical, generated_at included
  });

  it("a promotion that becomes visible after a later published version gets a fresh version", async () => {
    const { roomId, stub, f, claimId } = await promotedRoom();
    f.failLog = true;
    const other = (r: string) => addHeaderClaim(r, { section_hash: SECTION_2, fix: { symbol: "POST /v2/refund", header: "X-Idempotency-Key", value_kind: "uuid" } } as Partial<Claim>);
    await stageAll(stub, roomId, THREE, other);
    await runDurableObjectAlarm(stub); // P2 reserved v2, invisible (log down)
    await stub.retireBySection(SECTION, opId()); // P1 demoted, published at once
    const v3 = await stub.digest();
    expect(v3.digest_version).toBe(3);
    expect(v3.claims).toHaveLength(0);
    f.failLog = false;
    await runDurableObjectAlarm(stub);
    const v4 = await stub.digest();
    expect(v4.digest_version).toBe(4);
    expect(v4.claims).toHaveLength(1);
    expect(v4.claims[0]!.claim_id).not.toBe(claimId);
  });
});

describe("M6: a failed event emit leaves the pending row unemitted and retries with backoff", () => {
  it("keeps retrying until the emit succeeds; the log append happens once", async () => {
    const { roomId, stub, f } = await room();
    f.failEmit = true;
    await stageAll(stub, roomId, THREE);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1); // visible once logged
    let [p] = await sql<{ emitted: number; attempts: number }>(stub, "SELECT emitted, attempts FROM pending");
    expect(p).toMatchObject({ emitted: 0 });
    expect(p!.attempts).toBeGreaterThanOrEqual(1);
    expect(await runInDurableObject(stub, (_i, st) => st.storage.getAlarm())).not.toBeNull();
    await runDurableObjectAlarm(stub);
    [p] = await sql<{ emitted: number; attempts: number }>(stub, "SELECT emitted, attempts FROM pending");
    expect(p!.emitted).toBe(0);
    f.failEmit = false;
    await runDurableObjectAlarm(stub);
    expect(await sql(stub, "SELECT * FROM pending")).toHaveLength(0);
    expect(f.emits).toHaveLength(1);
    expect(f.log).toHaveLength(1);
  });
});

describe("H5: verified receipts are forwarded to the dream worker, deduplicated, never lost", () => {
  it("forwards one receipt per (org, claim_id) with its signature, and retries a failed send", async () => {
    const { stub, claimId, roomId, f } = await promotedRoom();
    const t = Date.now();
    const k1 = agentKey();
    await stub.receipts(
      [
        receipt(claimId, "gh:r1", false, { at: t - 2000, agent_key: k1 }),
        receipt(claimId, "gh:r1", true, { at: t - 1000, agent_key: k1 }),
        receipt(claimId, "gh:r2", false, { at: t }),
        receipt("clm_01ARZ3NDEKTSV4RRFFQ69G5FAV", "gh:r3", true), // unknown claim: not forwarded
      ],
      opId(),
    );
    await runDurableObjectAlarm(stub);
    expect(f.receiptBatches).toHaveLength(1);
    const b = f.receiptBatches[0]!;
    expect(b.batch_id).toMatch(/^rb_/);
    expect(b.room).toBe(roomId);
    const byOrg = Object.fromEntries(b.receipts.map((r) => [r.org, r]));
    expect(Object.keys(byOrg).sort()).toEqual(["gh:r1", "gh:r2"]);
    expect(byOrg["gh:r1"]!.input).toEqual({ claim_id: claimId, resolved: true, version: "5.1.0", env_hash: receipt(claimId, "x", true).env_hash, at: t - 1000 });
    expect(byOrg["gh:r1"]).toMatchObject({ sig: "S".repeat(86), agent_key: k1, weight: 0.8 });

    f.failEmitReceipts = true;
    await stub.receipts([receipt(claimId, "gh:r4", true)], opId());
    await runDurableObjectAlarm(stub);
    const [row] = await sql<{ batch_id: string; attempts: number }>(stub, "SELECT batch_id, attempts FROM receipt_outbox");
    expect(row!.attempts).toBeGreaterThanOrEqual(1);
    expect(f.receiptBatches).toHaveLength(1);
    f.failEmitReceipts = false;
    await runDurableObjectAlarm(stub);
    expect(await sql(stub, "SELECT * FROM receipt_outbox")).toHaveLength(0);
    expect(f.receiptBatches.map((x) => x.batch_id)).toEqual([b.batch_id, row!.batch_id]);
  });
});

// ---------------------------------------------------------------------------------------------
// Low
// ---------------------------------------------------------------------------------------------

describe("L1: a stage during the promotion check is not lost", () => {
  it("the completing claim promotes on the next alarm instead of waiting for the dream tick", async () => {
    const { roomId, stub, f } = await room((f) => f.reps.set("gh:org-b", { score: 0, cluster: "c-b" }));
    await stageAll(stub, roomId, THREE); // org-b uncounted: not ready
    const late = addHeaderClaim(roomId);
    let fired = false;
    await runInDurableObject(stub, (inst: RoomDO) => {
      const real = f.deps.reputation;
      f.deps.reputation = async (org) => {
        if (!fired) {
          fired = true;
          await inst.stage(signed(late, "gh:org-d", "google"), opId());
        }
        return real(org);
      };
    });
    await runDurableObjectAlarm(stub);
    expect(fired).toBe(true);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect((await sql<{ dirty: number }>(stub, "SELECT dirty FROM clusters"))[0]!.dirty).toBe(1);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1);
  });
});

describe("L2: a section change during promotion wins", () => {
  it("retireBySection racing a promotion leaves nothing active", async () => {
    const { roomId, stub, f } = await room();
    await stageAll(stub, roomId, THREE);
    let fired = false;
    await runInDurableObject(stub, (inst: RoomDO) => {
      const real = f.deps.reputation;
      f.deps.reputation = async (org) => {
        if (!fired) {
          fired = true;
          await inst.retireBySection(SECTION, opId());
        }
        return real(org);
      };
    });
    await runDurableObjectAlarm(stub);
    expect(fired).toBe(true);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect(await sql(stub, "SELECT * FROM promoted WHERE state = 'active'")).toHaveLength(0);
  });
});

describe("L3: 200 -> 200 evidence is not a fix", () => {
  it("three orgs reporting before_status 200 never promote", async () => {
    const { roomId, stub } = await room();
    await stageAll(stub, roomId, THREE, (r) => addHeaderClaim(r, { evidence: { before_status: 200, after_status: 200 } }));
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
  });
});

describe("L6: receipt weight is the sender's reputation at evaluation time", () => {
  it("successes from orgs later found to be Sybils stop shielding the claim", async () => {
    const { stub, claimId, f } = await promotedRoom();
    for (const o of ["gh:h1", "gh:h2", "gh:h3", "gh:h4"]) f.reps.set(o, { score: 1, cluster: "c-h" });
    await stub.receipts(["gh:h1", "gh:h2", "gh:h3", "gh:h4"].map((o) => receipt(claimId, o, true, { env_hash: ENV_B })), opId());
    await runDurableObjectAlarm(stub);
    for (const o of ["gh:h1", "gh:h2", "gh:h3", "gh:h4"]) f.reps.set(o, { score: 0, cluster: "c-h" });
    await stub.receipts(["gh:r1", "gh:r2", "gh:r3"].map((o) => receipt(claimId, o, false)), opId());
    await runDurableObjectAlarm(stub);
    // Frozen weights would give 2.4 / 6.4 < 50% (active); current weights give 2.4 / 2.4.
    expect(await state(stub, claimId)).toBe("contested");
  });
});

describe("L8: presence cannot be inflated", () => {
  const headers = (org: string, key: string, client: string, harness = "claude-code") => ({
    Upgrade: "websocket",
    [INTERNAL_HEADERS.verifiedOrg]: org,
    [INTERNAL_HEADERS.verifiedHarness]: harness,
    [INTERNAL_HEADERS.verifiedVendor]: "anthropic",
    [INTERNAL_HEADERS.verifiedAgentKey]: key,
    [INTERNAL_HEADERS.verifiedIat]: String(Date.now()),
    [INTERNAL_HEADERS.verifiedExp]: String(Date.now() + 3600_000),
    [INTERNAL_HEADERS.client]: client,
  });

  it("hello's client cannot override the upgrade kind", async () => {
    const { stub } = await room();
    const key = agentKey();
    const res = await stub.fetch("https://room.internal/ws", { headers: headers("gh:org-a", key, "mcp") });
    const ws = res.webSocket!;
    ws.accept();
    ws.send(JSON.stringify({ type: "hello", token: tokenFor("gh:org-a", key), client: "extension", last_digest_version: 0 }));
    await new Promise((r) => setTimeout(r, 50));
    const counts = await stub.metrics();
    expect(counts.presence).toEqual({ people: 0, agents: 1 });
    ws.close(1000);
  });

  it("the kind follows the authenticated harness, not the forwarded x-cm-client (which can only lower it)", async () => {
    const { stub } = await room();
    const open = async (harness: string, client: string) => {
      const key = agentKey();
      const res = await stub.fetch("https://room.internal/ws", { headers: headers("gh:org-a", key, client, harness) });
      expect(res.status).toBe(101);
      const ws = res.webSocket!;
      ws.accept();
      ws.send(JSON.stringify({ type: "hello", token: tokenFor("gh:org-a", key), client: "extension", last_digest_version: 0 }));
      return ws;
    };
    const a = await open("claude-code", "extension"); // claims people: counted as an agent
    const b = await open("extension", "mcp"); // extension token: a person
    const c = await open("extension", "dashboard"); // downgrade honoured: not counted
    await new Promise((r) => setTimeout(r, 50));
    expect((await stub.metrics()).presence).toEqual({ people: 1, agents: 1 });
    for (const w of [a, b, c]) w.close(1000);
  });

  it("ticket upgrades take the kind from the harness the ticket was issued for", async () => {
    const { stub } = await room();
    const key = agentKey();
    const { ticket } = await stub.issueWsTicket({ org: "gh:org-a", vendor: "anthropic", harness: "claude-code" }, key, {
      iat: Date.now(),
      exp: Date.now() + 3600_000,
    });
    const res = await stub.fetch("https://room.internal/ws", {
      headers: { Upgrade: "websocket", [INTERNAL_HEADERS.wsTicket]: ticket, [INTERNAL_HEADERS.client]: "extension" },
    });
    const ws = res.webSocket!;
    ws.accept();
    ws.send(JSON.stringify({ type: "hello", token: tokenFor("gh:org-a", key), client: "extension", last_digest_version: 0 }));
    await new Promise((r) => setTimeout(r, 50));
    expect((await stub.metrics()).presence).toEqual({ people: 0, agents: 1 });
    ws.close(1000);
  });

  it("caps open sockets per org", async () => {
    const { stub } = await room();
    await runInDurableObject(stub, (inst: RoomDO) => {
      inst.socketCapPerOrg = 2;
    });
    const open: WebSocket[] = [];
    for (let i = 0; i < 2; i++) {
      const r = await stub.fetch("https://room.internal/ws", { headers: headers("gh:org-a", agentKey(), "mcp") });
      expect(r.status).toBe(101);
      r.webSocket!.accept();
      open.push(r.webSocket!);
    }
    expect((await stub.fetch("https://room.internal/ws", { headers: headers("gh:org-a", agentKey(), "mcp") })).status).toBe(429);
    const other = await stub.fetch("https://room.internal/ws", { headers: headers("gh:org-b", agentKey(), "mcp") });
    expect(other.status).toBe(101);
    other.webSocket!.accept();
    for (const w of [...open, other.webSocket!]) w.close(1000);
  });
});

// ---------------------------------------------------------------------------------------------
// Policy units
// ---------------------------------------------------------------------------------------------

describe("policy helpers", () => {
  it("intersectRanges", () => {
    expect(intersectRanges(["^5", ">=5.2.0"])).toBe(">=5.2.0 <6.0.0");
    expect(intersectRanges(["<2", ">=3"])).toBeNull();
    expect(intersectRanges(["1.x || 3.x", ">=1.5.0"])).toBe(">=1.5.0 <2.0.0 || >=3.0.0 <4.0.0");
    expect(intersectRanges(["*"])).toBe("*");
    expect(intersectRanges(["5.1.0", "^5"])).toBe("5.1.0");
    expect(intersectRanges(["latest"])).toBeNull();
    expect(intersectRanges([])).toBeNull();
  });

  it("representatives use one claim per counted org", () => {
    const m = (principal: string, section_hash: string, version_range: string, created_at: number): Member => ({
      claim_id: "clm_" + principal + created_at,
      principal,
      model_vendor: "v",
      harness: "h",
      agent_key: "k",
      sig: "s",
      evidence: { before_status: 400, after_status: 200 },
      section_hash,
      version_range,
      source_ref: null,
      created_at,
    });
    const members = [
      m("x", "bad", ">=1.0.0", 0),
      m("x", "bad", ">=1.0.0", 1),
      m("x", "bad", ">=1.0.0", 2),
      m("a", "good", ">=5.0.0 <6", 3),
      m("b", "good", ">=5.0.0 <6", 4),
      m("c", "good", ">=5.0.0 <6", 5),
    ];
    expect(representatives({ members, anchors: ["a"] }, 3)).toMatchObject({ section_hash: "good", version_range: ">=5.0.0 <6.0.0" });
    expect(representatives({ members: members.slice(3, 5), anchors: [] }, 3)).toBeNull(); // 2 < k and no anchor
  });
});
