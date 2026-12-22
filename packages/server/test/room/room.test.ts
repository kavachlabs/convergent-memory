import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { INTERNAL_HEADERS, WS_PING_FRAME, WS_PONG_FRAME, opId, type PromotionRecord } from "@cm/shared";
import { describe, expect, it, vi } from "vitest";
import type { RoomDO } from "../../src/room/RoomDO";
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
  until,
} from "./helpers";

// Adapters are T5's; the room's deps are replaced with fakes below, but keep the modules inert anyway.
vi.mock("../../src/adapters/cache", () => ({ purgeDigest: vi.fn(async () => {}) }));
vi.mock("../../src/adapters/events", () => ({ emitEvent: vi.fn(async () => {}), emitReceipts: vi.fn(async () => {}), emitCandidates: vi.fn(async () => {}) }));

const THREE: Array<[string, string]> = [
  ["gh:org-a", "anthropic"],
  ["gh:org-b", "openai"],
  ["gh:org-c", "anthropic"],
];

async function promotedRoom() {
  const { roomId, stub } = freshRoom();
  const f = fakeDeps();
  await install(stub, f);
  await stageAll(stub, roomId, THREE);
  await runDurableObjectAlarm(stub);
  const d = await stub.digest();
  expect(d.claims).toHaveLength(1);
  return { roomId, stub, f, claimId: d.claims[0]!.claim_id };
}

describe("room id", () => {
  it("comes from ctx.id.name", async () => {
    const { roomId, stub } = freshRoom();
    expect(await runInDurableObject(stub, (_i, s) => s.id.name)).toBe(roomId);
    expect((await stub.digest()).room).toBe(roomId);
  });
});

describe("blind staging", () => {
  it("never serves staged claims; status does not count stagers", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    const r1 = await stub.stage(signed(addHeaderClaim(roomId), "gh:org-a", "anthropic"), opId());
    const r2 = await stub.stage(signed(addHeaderClaim(roomId), "gh:org-b", "openai"), opId());
    expect(r1).toEqual({ accepted: true });
    expect(r2).toEqual({ accepted: true });
    await runDurableObjectAlarm(stub);
    const d = await stub.digest();
    expect(d.claims).toEqual([]);
    expect(d.digest_version).toBe(0);
    expect(await stub.status()).toMatchObject({ agents_seen_week: 0, active_claims: 0 });
    expect(f.log).toHaveLength(0);
    expect(f.emits).toHaveLength(0);
  });

  it("rejects malformed and wrong-room claims, accepts the same claim shape regardless of cluster state", async () => {
    const { roomId, stub } = freshRoom();
    await install(stub, fakeDeps());
    expect(await stub.stage(signed(addHeaderClaim("web:docs.example.com/other"), "gh:org-a"), opId())).toEqual({ accepted: false });
    expect(await stub.stage(signed(addHeaderClaim(roomId, { risk_tier: 2 } as never), "gh:org-a"), opId())).toEqual({ accepted: false });
    expect(await stub.stage(signed(addHeaderClaim(roomId), "gh:org-a"), "bad-op")).toEqual({ accepted: false });
    // A claim that seeds a new cluster and one that joins an existing cluster get identical answers.
    expect(await stub.stage(signed(addHeaderClaim(roomId), "gh:org-a"), opId())).toEqual({ accepted: true });
    expect(await stub.stage(signed(addHeaderClaim(roomId), "gh:org-b", "openai"), opId())).toEqual({ accepted: true });
  });
});

describe("promotion thresholds", () => {
  it("promotes exactly when the 3rd distinct org (tier 1) arrives, once", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    await stageAll(stub, roomId, THREE.slice(0, 2));
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);

    await stageAll(stub, roomId, THREE.slice(2));
    await runDurableObjectAlarm(stub);
    const d = await stub.digest();
    expect(d.claims).toHaveLength(1);
    const e = d.claims[0]!;
    expect(e).toMatchObject({ kind: "add_header", state: "active", principals: 3, vendors: 2, risk_tier: 1, log_index: 0 });
    expect(e.fix).toEqual({ symbol: "POST /v2/charge", header: "x-idempotency-key", value_kind: "uuid" });
    expect(d.digest_version).toBe(1);
    expect(f.log).toHaveLength(1);
    const ev = f.log[0] as PromotionRecord;
    expect(ev.type).toBe("promotion");
    expect(ev.principals).toEqual(["gh:org-a", "gh:org-b", "gh:org-c"]);
    expect(ev.contributions).toHaveLength(3);
    expect(f.purges).toEqual([1]);
    expect(f.emits).toHaveLength(1);
    expect((await stub.status()).active_claims).toBe(1);

    // More agreeing claims later do not promote again.
    await stageAll(stub, roomId, [["gh:org-d", "google"]]);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1);
    expect(f.log).toHaveLength(1);
  });

  it("counts one org once however many agents and vendors it runs", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    await stageAll(stub, roomId, [
      ["gh:org-a", "anthropic"],
      ["gh:org-a", "openai"],
      ["gh:org-a", "google"],
      ["gh:org-a", "mistral"],
      ["gh:org-b", "openai"],
    ]);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("never promotes a single-vendor cluster", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    await stageAll(stub, roomId, ["a", "b", "c", "d", "e", "f"].map((x) => [`gh:org-${x}`, "anthropic"] as [string, string]));
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("needs two trust clusters and an established principal", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    for (const o of ["gh:org-a", "gh:org-b", "gh:org-c"]) f.reps.set(o, { score: 0.9, cluster: "ring" });
    await install(stub, f);
    await stageAll(stub, roomId, THREE);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);

    const r2 = freshRoom();
    const g = fakeDeps();
    for (const [o] of THREE) g.reps.set(o, { score: 0.1, cluster: "c-" + o.slice(-1) });
    await install(r2.stub, g);
    await stageAll(r2.stub, r2.roomId, THREE);
    await runDurableObjectAlarm(r2.stub);
    expect((await r2.stub.digest()).claims).toHaveLength(0);
    // One principal becomes established: the next dream/dirty check promotes.
    g.reps.set("gh:org-a", { score: 0.5, cluster: "c-a" });
    const [cl] = await sql<{ cluster_id: string }>(r2.stub, "SELECT cluster_id FROM clusters");
    expect(await r2.stub.promote(cl!.cluster_id, opId())).not.toBeNull();
    expect((await r2.stub.digest()).claims).toHaveLength(1);
  });

  it("tier 2 never promotes without the sandbox flag, and does with it at k=5", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    const five = ["a", "b", "c", "d", "e"].map((x, i) => [`gh:org-${x}`, i % 2 ? "openai" : "anthropic"] as [string, string]);
    await stageAll(stub, roomId, five, changeDefaultClaim);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);

    const [cl] = await sql<{ cluster_id: string }>(stub, "SELECT cluster_id FROM clusters");
    const op = opId();
    expect(await stub.markSandboxPassed(cl!.cluster_id, op)).toBe(true);
    expect(await stub.markSandboxPassed(cl!.cluster_id, op)).toBe(true);
    await runDurableObjectAlarm(stub);
    const d = await stub.digest();
    expect(d.claims).toHaveLength(1);
    expect(d.claims[0]).toMatchObject({ kind: "change_default", risk_tier: 2, principals: 5 });
  });

  it("tier 2 with the sandbox flag still needs 5 orgs", async () => {
    const { roomId, stub } = freshRoom();
    await install(stub, fakeDeps());
    await stageAll(stub, roomId, THREE.concat([["gh:org-d", "google"]]), changeDefaultClaim);
    const [cl] = await sql<{ cluster_id: string }>(stub, "SELECT cluster_id FROM clusters");
    await stub.markSandboxPassed(cl!.cluster_id, opId());
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("failed-evidence claims are excluded from the cluster entirely: never count, never veto", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    await stageAll(stub, roomId, THREE.slice(0, 2));
    await stub.stage(
      signed(addHeaderClaim(roomId, { evidence: { before_status: 400, after_status: 500 } }), "gh:org-c", "google"),
      opId(),
    );
    // Two successful orgs + one failed org: the failed one does not count toward k.
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    // A third successful org completes k=3; the failed member does not veto.
    await stageAll(stub, roomId, [["gh:org-d", "google"]]);
    await runDurableObjectAlarm(stub);
    const d = await stub.digest();
    expect(d.claims).toHaveLength(1);
    expect(d.claims[0]!.principals).toBe(3);
    expect((f.emits[0] as PromotionRecord).contributions.map((c) => c.org).sort()).toEqual(["gh:org-a", "gh:org-b", "gh:org-d"]);
  });

  it("three failed-evidence claims never promote (rule 5)", async () => {
    const { roomId, stub } = freshRoom();
    await install(stub, fakeDeps());
    for (const [org, vendor] of THREE)
      await stub.stage(signed(addHeaderClaim(roomId, { evidence: { before_status: 400, after_status: 500 } }), org, vendor), opId());
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("clusters only overlapping version ranges (clique rule)", async () => {
    const { roomId, stub } = freshRoom();
    await install(stub, fakeDeps());
    await stub.stage(signed(addHeaderClaim(roomId, { version_range: ">=1.0.0 <3" }), "gh:org-a"), opId());
    await stub.stage(signed(addHeaderClaim(roomId, { version_range: ">=2.0.0 <5" }), "gh:org-b", "openai"), opId());
    // Overlaps the second but not the first: starts its own cluster.
    await stub.stage(signed(addHeaderClaim(roomId, { version_range: ">=4.0.0 <6" }), "gh:org-c"), opId());
    const rows = await sql<{ version_range: string; n: number }>(
      stub,
      "SELECT s.version_range, (SELECT COUNT(*) FROM staged t WHERE t.cluster_id = s.cluster_id) AS n FROM staged s",
    );
    const size = Object.fromEntries(rows.map((r) => [r.version_range, r.n]));
    expect(size).toEqual({ ">=1.0.0 <3": 2, ">=2.0.0 <5": 2, ">=4.0.0 <6": 1 });
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
  });
});

describe("idempotency and crash safety", () => {
  it("dedupes stage retries by opId and by claim_id", async () => {
    const { roomId, stub } = freshRoom();
    await install(stub, fakeDeps());
    const c = addHeaderClaim(roomId);
    const op = opId();
    expect(await stub.stage(signed(c, "gh:org-a"), op)).toEqual({ accepted: true });
    expect(await stub.stage(signed(c, "gh:org-a"), op)).toEqual({ accepted: true });
    expect(await stub.stage(signed(c, "gh:org-a"), opId())).toEqual({ accepted: true });
    const [{ n }] = (await sql<{ n: number }>(stub, "SELECT COUNT(*) AS n FROM staged")) as [{ n: number }];
    expect(n).toBe(1);
  });

  it("promote with the same opId returns the same event and appends once", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    await stageAll(stub, roomId, THREE);
    const [cl] = await sql<{ cluster_id: string }>(stub, "SELECT cluster_id FROM clusters");
    const op = opId();
    const e1 = await stub.promote(cl!.cluster_id, op);
    const e2 = await stub.promote(cl!.cluster_id, op);
    expect(e1).not.toBeNull();
    expect(e2).toEqual(e1);
    expect(await stub.promote(cl!.cluster_id, opId())).toBeNull();
    await runDurableObjectAlarm(stub);
    expect(f.log).toHaveLength(1);
    expect((await stub.digest()).claims).toHaveLength(1);
  });

  it("keeps a promotion invisible until the log append succeeds, then retries from the alarm", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    f.failLog = true;
    await install(stub, f);
    await stageAll(stub, roomId, THREE);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect(await sql(stub, "SELECT * FROM pending")).toHaveLength(1);
    expect(f.emits).toHaveLength(0);

    f.failLog = false;
    f.failPurge = true;
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1);
    expect(f.log).toHaveLength(1);
    expect(await sql(stub, "SELECT * FROM pending")).toHaveLength(1); // purge still owed

    f.failPurge = false;
    await runDurableObjectAlarm(stub);
    expect(await sql(stub, "SELECT * FROM pending")).toHaveLength(0);
    expect(f.purges).toEqual([1]);
    expect(f.emits).toHaveLength(1);
    expect(f.log).toHaveLength(1);
  });

  it("re-sends the same log opId after a lost append response", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    // The log stores the event but the room never learns the index (response lost).
    const real = f.deps.logAppend;
    let first = true;
    f.deps.logAppend = async (r, e, op) => {
      const res = await real(r, e, op);
      if (first) {
        first = false;
        throw new Error("connection reset");
      }
      return res;
    };
    await stageAll(stub, roomId, THREE);
    // promote() tries once (response lost); the same alarm tick re-runs pending with the same log opId.
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1);
    expect(f.log).toHaveLength(1);
    expect(f.appendCalls).toBe(2);
    expect(new Set(f.logOps.keys()).size).toBe(1);
  });
});

describe("receipts and demotion", () => {
  it("ignores failures outside the claim's version scope", async () => {
    const { stub, claimId } = await promotedRoom();
    await stub.receipts(
      ["gh:r1", "gh:r2", "gh:r3", "gh:r4", "gh:r5"].map((o) => receipt(claimId, o, false, { version: "4.2.0" })),
      opId(),
    );
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1);
  });

  it("H2: a success in environment A never excuses failures in environment B", async () => {
    const { stub, claimId } = await promotedRoom();
    await stub.receipts(["gh:ok1", "gh:ok2"].map((o) => receipt(claimId, o, true)), opId());
    await stub.receipts(["gh:r1", "gh:r2", "gh:r3"].map((o) => receipt(claimId, o, false, { env_hash: ENV_B })), opId());
    await runDurableObjectAlarm(stub);
    // 3 x 0.8 = 2.4 failure weight of 4.0 total: contested, although ENV_A is a qualified success environment.
    expect((await stub.digest()).claims).toHaveLength(0);
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("contested");
  });

  it("H2: a qualified success environment excuses failures in that same environment only while it outweighs them", async () => {
    const { stub, claimId } = await promotedRoom();
    await stub.receipts(["gh:ok1", "gh:ok2", "gh:ok3"].map((o) => receipt(claimId, o, true)), opId());
    await stub.receipts(["gh:r1", "gh:r2"].map((o) => receipt(claimId, o, false)), opId());
    await runDurableObjectAlarm(stub);
    // ENV_A: successes 2.4 from 3 orgs outweigh failures 1.6 there: excused.
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("active");
    await stub.receipts(["gh:r3", "gh:r4"].map((o) => receipt(claimId, o, false)), opId());
    await runDurableObjectAlarm(stub);
    // Failures 3.2 now outweigh successes 2.4 in ENV_A: they count (3.2 of 5.6 total) -> contested.
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("contested");
  });

  it("moves active -> contested -> stale_reverify on in-scope weighted failures, counting each org once", async () => {
    const { stub, claimId, f } = await promotedRoom();
    // One org spamming failures counts once (weight 0.8 < 2.0).
    await stub.receipts([1, 2, 3, 4, 5].map(() => receipt(claimId, "gh:r1", false)), opId());
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1);

    // Zero-reputation orgs carry no weight.
    for (const o of ["gh:z1", "gh:z2", "gh:z3", "gh:z4"]) f.reps.set(o, { score: 0, cluster: "z" });
    await stub.receipts(["gh:z1", "gh:z2", "gh:z3", "gh:z4"].map((o) => receipt(claimId, o, false)), opId());
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1);

    await stub.receipts(["gh:r2", "gh:r3"].map((o) => receipt(claimId, o, false)), opId()); // 3 x 0.8 = 2.4
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("contested");
    expect(f.log.at(-1)).toMatchObject({ type: "demotion", from: "active", to: "contested", reason: "failed_receipts" });

    await stub.receipts(["gh:r4", "gh:r5"].map((o) => receipt(claimId, o, false)), opId()); // 5 x 0.8 = 4.0
    await runDurableObjectAlarm(stub);
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("stale_reverify");
    expect(f.log.map((e) => e.type)).toEqual(["promotion", "demotion", "demotion"]);
  });

  it("dedupes receipt batches by opId", async () => {
    const { stub, claimId } = await promotedRoom();
    const op = opId();
    const batch = [receipt(claimId, "gh:r1", false)];
    await stub.receipts(batch, op);
    await stub.receipts(batch, op);
    await runDurableObjectAlarm(stub);
    await stub.receipts(batch, op);
    await runDurableObjectAlarm(stub);
    expect(await sql(stub, "SELECT * FROM receipts")).toHaveLength(1);
  });
});

describe("retirement", () => {
  it("retireBySection moves bound claims to stale_reverify, idempotent per opId", async () => {
    const { stub, f } = await promotedRoom();
    const op = opId();
    expect(await stub.retireBySection("c".repeat(64), opId())).toBe(0);
    expect(await stub.retireBySection(SECTION, op)).toBe(1);
    expect(await stub.retireBySection(SECTION, op)).toBe(1);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("stale_reverify");
    expect(f.log.at(-1)).toMatchObject({ type: "demotion", to: "stale_reverify", reason: "section_changed" });
    expect(f.log).toHaveLength(2);
    const d = await stub.digest();
    expect(d.digest_version).toBe(2);
  });

  it("retireMerged retires claims for a merged docs fix", async () => {
    const { stub, f } = await promotedRoom();
    expect(await stub.retireMerged(SECTION, opId())).toBe(1);
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("retired");
    expect(f.log.at(-1)).toMatchObject({ type: "retirement", to: "retired", reason: "docs_fix_merged" });
    expect(await stub.retireMerged(SECTION, opId())).toBe(0);
  });

  it("a cluster whose claim went stale does not absorb new claims", async () => {
    const { roomId, stub } = await promotedRoom();
    await stub.retireBySection(SECTION, opId());
    await stub.stage(signed(addHeaderClaim(roomId), "gh:org-z"), opId());
    const [{ n }] = (await sql<{ n: number }>(stub, "SELECT COUNT(*) AS n FROM clusters")) as [{ n: number }];
    expect(n).toBe(2);
  });
});

describe("alarm housekeeping", () => {
  it("expires staged rows past STAGED_TTL_MS on the dream tick", async () => {
    const { roomId, stub } = freshRoom();
    await install(stub, fakeDeps());
    await stageAll(stub, roomId, THREE.slice(0, 2));
    await runInDurableObject(stub, (_i, s) => {
      s.storage.sql.exec("UPDATE staged SET created_at = 0");
      s.storage.sql.exec("UPDATE meta SET v = '0' WHERE k = 'dream_due'");
    });
    await runDurableObjectAlarm(stub);
    expect(await sql(stub, "SELECT * FROM staged")).toHaveLength(0);
    expect(await sql(stub, "SELECT * FROM clusters")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// WebSockets
// ---------------------------------------------------------------------------------------------

/**
 * Headers the gateway sets after verifying a bearer token (INTERNAL_HEADERS). The kind follows the token's harness, so
 * an "extension" connection is a token minted with harness "extension".
 */
function agentHeaders(org: string, key: string, client = "mcp", exp = Date.now() + 3600_000): Record<string, string> {
  return {
    [INTERNAL_HEADERS.verifiedOrg]: org,
    [INTERNAL_HEADERS.verifiedHarness]: client === "extension" ? "extension" : "claude-code",
    [INTERNAL_HEADERS.verifiedVendor]: "anthropic",
    [INTERNAL_HEADERS.verifiedAgentKey]: key,
    [INTERNAL_HEADERS.verifiedIat]: String(Date.now() - 1000),
    [INTERNAL_HEADERS.verifiedExp]: String(exp),
    [INTERNAL_HEADERS.client]: client,
  };
}

async function upgrade(stub: DurableObjectStub<RoomDO>, headers: Record<string, string>): Promise<Response> {
  return stub.fetch("https://room.internal/ws", { headers: { Upgrade: "websocket", ...headers } });
}

async function connect(stub: DurableObjectStub<RoomDO>, headers: Record<string, string>) {
  const res = await upgrade(stub, headers);
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const msgs: string[] = [];
  let closed: number | null = null;
  ws.addEventListener("message", (e) => {
    msgs.push(typeof e.data === "string" ? e.data : "<binary>");
  });
  ws.addEventListener("close", (e) => {
    closed = e.code;
  });
  ws.accept();
  return { ws, msgs, closed: () => closed };
}

describe("websockets", () => {
  it("rejects non-upgrade requests", async () => {
    const { stub } = freshRoom();
    expect((await stub.fetch("https://room.internal/ws")).status).toBe(426);
  });

  it("auto-responds to ping, requires hello, sends digest_changed and presence_summary", async () => {
    const { stub } = await promotedRoom();
    const keyA = agentKey();
    const keyB = agentKey();
    const c = await connect(stub, agentHeaders("gh:org-a", keyA));
    c.ws.send(WS_PING_FRAME);
    await until(() => c.msgs.includes(WS_PONG_FRAME));

    c.ws.send(JSON.stringify({ type: "presence", state: "working" }));
    await until(() => c.msgs.some((m) => m.includes("hello_required")));

    c.ws.send(JSON.stringify({ type: "hello", token: tokenFor("gh:org-a", keyA), client: "mcp", last_digest_version: 0 }));
    await until(() => c.msgs.includes(JSON.stringify({ type: "digest_changed", digest_version: 1 })));

    const p = await connect(stub, agentHeaders("gh:org-b", keyB, "extension"));
    p.ws.send(JSON.stringify({ type: "hello", token: tokenFor("gh:org-b", keyB), client: "extension", last_digest_version: 1 }));
    await new Promise((r) => setTimeout(r, 50));
    expect(p.msgs.some((m) => m.includes("digest_changed"))).toBe(false); // already current
    await runInDurableObject(stub, (i: RoomDO) => (i as unknown as { flushPresence(): void }).flushPresence());
    await until(() => c.msgs.includes(JSON.stringify({ type: "presence_summary", people: 1, agents: 1 })));

    // Digest pushes reach hello'd sockets.
    await stub.retireBySection(SECTION, opId());
    await until(() => c.msgs.some((m) => m.includes('"claim_state"') && m.includes("stale_reverify")));
    await until(() => c.msgs.includes(JSON.stringify({ type: "digest_changed", digest_version: 2 })));
    c.ws.close(1000);
    p.ws.close(1000);
  });

  it("binds hello to the authenticated org and agent key; tickets are single-use; no anonymous upgrades", async () => {
    const { stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    const keyA = agentKey();
    const bad = await connect(stub, agentHeaders("gh:org-a", keyA));
    bad.ws.send(JSON.stringify({ type: "hello", token: tokenFor("gh:org-b", keyA), client: "mcp", last_digest_version: 0 }));
    await until(() => bad.msgs.some((m) => m.includes("unauthorized")));
    await until(() => bad.closed() !== null);

    const badKey = await connect(stub, agentHeaders("gh:org-a", keyA));
    badKey.ws.send(JSON.stringify({ type: "hello", token: tokenFor("gh:org-a", agentKey()), client: "mcp", last_digest_version: 0 }));
    await until(() => badKey.msgs.some((m) => m.includes("unauthorized")));

    // Ticket path (browsers): issued for a verified agent, consumed once by the upgrade.
    const keyC = agentKey();
    const { ticket, expires_at } = await stub.issueWsTicket({ org: "gh:org-c", vendor: "anthropic", harness: "claude-code" }, keyC);
    expect(expires_at - Date.now()).toBeLessThanOrEqual(60_000);
    const good = await connect(stub, { [INTERNAL_HEADERS.wsTicket]: ticket, [INTERNAL_HEADERS.client]: "extension" });
    expect((await upgrade(stub, { [INTERNAL_HEADERS.wsTicket]: ticket })).status).toBe(401); // replay
    expect((await upgrade(stub, { [INTERNAL_HEADERS.wsTicket]: "A".repeat(43) })).status).toBe(401); // unknown
    good.ws.send(JSON.stringify({ type: "hello", token: tokenFor("gh:org-c", keyC), client: "extension", last_digest_version: 0 }));
    good.ws.send(WS_PING_FRAME.replace("}", " }")); // non-exact ping: handled by the room itself
    await until(() => good.msgs.includes(WS_PONG_FRAME));
    expect(good.msgs.some((m) => m.includes("error"))).toBe(false);

    // No verified headers and no ticket: refused before any socket exists.
    expect((await upgrade(stub, {})).status).toBe(401);
    expect((await upgrade(stub, { [INTERNAL_HEADERS.verifiedOrg]: "gh:org-d" })).status).toBe(401); // partial headers
    good.ws.close(1000);

    // hello'd agents count in status (flushed on the alarm), stagers never do.
    await runDurableObjectAlarm(stub);
    expect((await stub.status()).agents_seen_week).toBe(1);
  });

  it("expired tickets are refused", async () => {
    const { stub } = freshRoom();
    const { ticket } = await stub.issueWsTicket({ org: "gh:org-c", vendor: "anthropic", harness: "claude-code" }, agentKey());
    await sql(stub, "UPDATE ws_tickets SET expires_at = 1");
    expect((await upgrade(stub, { [INTERNAL_HEADERS.wsTicket]: ticket })).status).toBe(401);
  });

  it("enforces the 4KB frame limit and a per-socket rate limit", async () => {
    const { stub } = freshRoom();
    await install(stub, fakeDeps());
    const big = await connect(stub, agentHeaders("gh:org-a", agentKey()));
    big.ws.send(JSON.stringify({ type: "presence", state: "x".repeat(5000) }));
    await until(() => big.msgs.some((m) => m.includes("too_large")));
    await until(() => big.closed() !== null);

    const spam = await connect(stub, agentHeaders("gh:org-a", agentKey()));
    for (let i = 0; i < 20; i++) spam.ws.send("{}");
    await until(() => spam.msgs.some((m) => m.includes("rate_limited")));
    await until(() => spam.closed() !== null);
  });
});

describe("integration decisions (T10)", () => {
  it("tier 2: the alarm sends the canonical fix to the sandbox adapter and promotes on a pass", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    await install(stub, f);
    const five = ["a", "b", "c", "d", "e"].map((x, i) => [`gh:org-${x}`, i % 2 ? "openai" : "anthropic"] as [string, string]);
    await stageAll(stub, roomId, five, changeDefaultClaim);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect(f.sandboxProbes).toHaveLength(1);
    const probe = f.sandboxProbes[0]!;
    expect(probe).toMatchObject({ room: roomId, kind: "change_default", risk_tier: 2 });
    expect(Object.keys(probe).sort()).toEqual(["cluster_id", "error_sig", "fix", "kind", "probe_id", "risk_tier", "room", "version_range"]);
    // Rate limited per cluster: a second alarm right away does not re-probe.
    await sql(stub, "UPDATE clusters SET dirty = 1");
    await runDurableObjectAlarm(stub);
    expect(f.sandboxProbes).toHaveLength(1);
    // Next window, the runner passes: sandbox_passed is set and the cluster promotes.
    f.sandboxPass = true;
    await sql(stub, "UPDATE clusters SET dirty = 1, sandbox_checked_at = 0");
    await runDurableObjectAlarm(stub);
    expect(f.sandboxProbes).toHaveLength(2);
    expect((await stub.digest()).claims).toHaveLength(1);
  });

  it("tier 2 below k is never sent to the sandbox", async () => {
    const { roomId, stub } = freshRoom();
    const f = fakeDeps();
    f.sandboxPass = true;
    await install(stub, f);
    await stageAll(stub, roomId, THREE.concat([["gh:org-d", "google"]]), changeDefaultClaim);
    await runDurableObjectAlarm(stub);
    expect(f.sandboxProbes).toHaveLength(0);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("receipts acknowledged by receipts() are already durable (SQLite inbox) before the alarm", async () => {
    const { stub, claimId } = await promotedRoom();
    const op = opId();
    await stub.receipts(["gh:r1", "gh:r2"].map((o) => receipt(claimId, o, false)), op);
    const inbox = await sql<{ op_id: string }>(stub, "SELECT op_id FROM receipt_inbox");
    expect(inbox.map((r) => r.op_id)).toEqual([op]);
    await stub.receipts(["gh:r1", "gh:r2"].map((o) => receipt(claimId, o, false)), op); // retry: deduped
    expect(await sql(stub, "SELECT op_id FROM receipt_inbox")).toHaveLength(1);
    await runDurableObjectAlarm(stub);
    expect(await sql(stub, "SELECT op_id FROM receipt_inbox")).toHaveLength(0);
    expect(await sql(stub, "SELECT * FROM receipts")).toHaveLength(2);
    await stub.receipts(["gh:r1", "gh:r2"].map((o) => receipt(claimId, o, false)), op); // after processing
    await runDurableObjectAlarm(stub);
    expect(await sql(stub, "SELECT * FROM receipts")).toHaveLength(2);
  });

  it("exposure invariant: digest entries are re-checked against promoted; violations are withheld and counted", async () => {
    const { stub, claimId } = await promotedRoom();
    await stub.digest();
    let m = await stub.metrics();
    expect(m.exposure.exposed).toBe(0);
    expect(m.exposure.entries_checked).toBeGreaterThanOrEqual(1);
    expect(m.claims.active).toBe(1);
    expect(m.recent.map((r) => r.claim_id)).toEqual([claimId]);
    // H4: a staged row sharing a served claim_id (e.g. an attacker re-using a public id) cannot suppress it: the
    // check is by provenance (promoted row + its cluster's promoted_claim_id), not by id.
    await sql(
      stub,
      `INSERT INTO staged SELECT ?, error_sig, section_hash, version_range, kind, fix_json, evidence_json, source_ref,
         'gh:x', 'anthropic', 'h', 'k', 'cl', 0, 's', 0 FROM promoted WHERE claim_id = ?`,
      claimId,
      claimId,
    );
    expect((await stub.digest()).claims.map((c) => c.claim_id)).toEqual([claimId]);
    expect((await stub.metrics()).exposure.exposed).toBe(0);
    // Simulate a bug that puts a row into promoted without promote() (no cluster records it): withheld and counted.
    await sql(
      stub,
      `INSERT INTO promoted SELECT 'clm_01ARZ3NDEKTSV4RRFFQ69G5FAV', 'cls_bogus', error_sig, section_hash, version_range, kind, fix_json,
         evidence_json, source_ref, risk_tier, 'active', principals, vendors, promoted_at + 1, 7, digest_version, updated_at
         FROM promoted WHERE claim_id = ?`,
      claimId,
    );
    expect((await stub.digest()).claims.map((c) => c.claim_id)).toEqual([claimId]);
    m = await stub.metrics();
    expect(m.exposure.exposed).toBe(1);
    expect(Object.keys(m).sort()).toEqual(
      ["agents_seen_week", "claims", "digest_version", "exposure", "presence", "receipts", "recent", "room"].sort(),
    );
  });

  it("failureStats is counts only", async () => {
    const { roomId, stub } = freshRoom();
    await install(stub, fakeDeps());
    await stageAll(stub, roomId, THREE.slice(0, 2));
    const stats = await stub.failureStats();
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ room: roomId, reports: 2, orgs: 2, variants: 1, kind: "add_header" });
    expect(Object.keys(stats[0]!).sort()).toEqual(["error_sig", "first_seen", "kind", "last_seen", "orgs", "reports", "room", "variants"]);
  });
});
