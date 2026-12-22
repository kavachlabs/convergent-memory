/**
 * Fix round 1, cross-lane items on the Room DO:
 *  - L7 (room side): staged claims keep their token iat; promotion drops members whose agent is revoked, cut off by an
 *    org-level not-before, or rotated out (agentStatus), cached per check pass; sockets close on expiry / revocation.
 *  - Receipt forwarding: batches of at most 1000 receipts, ForwardedReceipt.input = exactly the 5 ReceiptInput fields.
 *  - emitEvent always gets the log index.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { INTERNAL_HEADERS, opId, type PromotionRecord } from "@cm/shared";
import { describe, expect, it, vi } from "vitest";
import type { RoomDO } from "../../src/room/RoomDO";
import { MAX_FORWARDED_PER_BATCH } from "../../src/room/RoomDO";
import {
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

vi.mock("../../src/adapters/cache", () => ({ purgeDigest: vi.fn(async () => {}) }));
vi.mock("../../src/adapters/events", () => ({ emitEvent: vi.fn(async () => {}), emitReceipts: vi.fn(async () => {}), emitCandidates: vi.fn(async () => {}) }));

async function room() {
  const { roomId, stub } = freshRoom();
  const f = fakeDeps();
  await install(stub, f);
  return { roomId, stub, f };
}

const PARTS: Array<[string, string]> = [
  ["gh:org-a", "anthropic"],
  ["gh:org-b", "openai"],
  ["gh:org-c", "anthropic"],
];

describe("L7: promotion drops revoked agents", () => {
  it("stores each staged claim's token iat; a token that names another org or agent key is refused", async () => {
    const { roomId, stub } = await room();
    const key = agentKey();
    const iat = Date.now() - 5000;
    expect(await stub.stage(signed(addHeaderClaim(roomId), "gh:org-a", "anthropic", "claude-code", key, iat), opId())).toEqual({ accepted: true });
    const [row] = await sql<{ token_iat: number }>(stub, "SELECT token_iat FROM staged");
    expect(row!.token_iat).toBe(iat);
    const other = signed(addHeaderClaim(roomId), "gh:org-a");
    expect(await stub.stage({ ...other, token: tokenFor("gh:org-b", other.agent_key) }, opId())).toEqual({ accepted: false });
    expect(await stub.stage({ ...other, token: tokenFor("gh:org-a", agentKey()) }, opId())).toEqual({ accepted: false });
    expect(await stub.stage({ ...other, token: "not-a-token" }, opId())).toEqual({ accepted: false });
  });

  it("a revoked agent's claim does not count; the cluster promotes once enough valid members remain, without it", async () => {
    const { roomId, stub, f } = await room();
    const keys = PARTS.map(() => agentKey());
    for (let i = 0; i < PARTS.length; i++)
      await stub.stage(signed(addHeaderClaim(roomId), PARTS[i]![0], PARTS[i]![1], "claude-code", keys[i]), opId());
    f.revoked.add(keys[2]!);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    expect(f.log).toHaveLength(0);

    const keyD = agentKey();
    await stub.stage(signed(addHeaderClaim(roomId), "gh:org-d", "google", "claude-code", keyD), opId());
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1);
    const ev = f.log[0] as PromotionRecord;
    expect(ev.contributions.map((c) => c.agent_key).sort()).toEqual([keys[0], keys[1], keyD].sort());
    expect(ev.principals).not.toContain("gh:org-c");
  });

  it("org-level cut-off: claims staged with a token issued before tokens_not_before are dropped", async () => {
    const { roomId, stub, f } = await room();
    const old = Date.now() - 60_000;
    await stub.stage(signed(addHeaderClaim(roomId), "gh:org-a", "anthropic", "claude-code", agentKey(), old), opId());
    await stub.stage(signed(addHeaderClaim(roomId), "gh:org-b", "openai"), opId());
    await stub.stage(signed(addHeaderClaim(roomId), "gh:org-c", "anthropic"), opId());
    f.notBefore.set("gh:org-a", Date.now() - 30_000);
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    // Status lookups carry the stored iat.
    expect(f.statusCalls.find((c) => c.org === "gh:org-a")!.iat).toBe(old);
  });

  it("rows staged before schema version 4 (token_iat NULL) are looked up with iat 0", async () => {
    const { roomId, stub, f } = await room();
    await stageAll(stub, roomId, PARTS);
    await sql(stub, "UPDATE staged SET token_iat = NULL WHERE principal = 'gh:org-a'");
    f.notBefore.set("gh:org-a", 1);
    await runDurableObjectAlarm(stub);
    expect(f.statusCalls.find((c) => c.org === "gh:org-a")!.iat).toBe(0);
    expect((await stub.digest()).claims).toHaveLength(0);
  });

  it("an unreachable Principal DO fails closed (the member does not count)", async () => {
    const { roomId, stub, f } = await room();
    await stageAll(stub, roomId, PARTS);
    f.failStatus = true;
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(0);
    f.failStatus = false;
    await stub.stage(signed(addHeaderClaim(roomId), "gh:org-d", "google"), opId());
    await runDurableObjectAlarm(stub);
    expect((await stub.digest()).claims).toHaveLength(1);
  });

  it("small clusters make no status lookups; one lookup per member per check pass (sandbox check + promote share it)", async () => {
    const { roomId, stub, f } = await room();
    await stub.stage(signed(addHeaderClaim(roomId), "gh:org-a", "anthropic"), opId());
    await runDurableObjectAlarm(stub);
    expect(f.statusCalls).toHaveLength(0); // fails the cheap checks first

    const t2 = await room();
    t2.f.sandboxPass = true;
    const five: Array<[string, string]> = ["a", "b", "c", "d", "e"].map((x, i) => [`gh:org-${x}`, i % 2 ? "openai" : "anthropic"]);
    await stageAll(t2.stub, t2.roomId, five, (r) => changeDefaultClaim(r));
    await runDurableObjectAlarm(t2.stub);
    expect(t2.f.sandboxProbes).toHaveLength(1);
    expect((await t2.stub.digest()).claims).toHaveLength(1);
    expect(t2.f.statusCalls).toHaveLength(5);
  });
});

describe("emitEvent always carries the log index", () => {
  it("passes the index the log returned", async () => {
    const { roomId, stub, f } = await room();
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    expect(f.emits).toHaveLength(1);
    expect(f.emitIndexes).toEqual([0]);
    expect((await stub.digest()).claims[0]!.log_index).toBe(0);
  });
});

describe("receipt forwarding batches", () => {
  it("splits a large flush into batches of at most 1000 receipts whose input is exactly the 5 ReceiptInput fields", async () => {
    const { roomId, stub, f } = await room();
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const claimId = (await stub.digest()).claims[0]!.claim_id;
    const total = 1200;
    for (let b = 0; b < total / 100; b++)
      await stub.receipts(
        Array.from({ length: 100 }, (_, i) => receipt(claimId, `gh:r${b}-${i}`, true)),
        opId(),
      );
    await runDurableObjectAlarm(stub);
    expect(MAX_FORWARDED_PER_BATCH).toBeLessThanOrEqual(1000);
    expect(f.receiptBatches.length).toBeGreaterThanOrEqual(2);
    expect(f.receiptBatches.reduce((n, b) => n + b.receipts.length, 0)).toBe(total);
    expect(new Set(f.receiptBatches.map((b) => b.batch_id)).size).toBe(f.receiptBatches.length);
    for (const b of f.receiptBatches) {
      expect(b.receipts.length).toBeLessThanOrEqual(1000);
      expect(b.room).toBe(roomId);
      for (const r of b.receipts) {
        expect(Object.keys(r.input).sort()).toEqual(["at", "claim_id", "env_hash", "resolved", "version"]);
        expect(Object.keys(r).sort()).toEqual(["agent_key", "input", "org", "sig", "weight"]);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------------------------

function headers(org: string, key: string, exp = Date.now() + 3600_000, iat = Date.now() - 1000): Record<string, string> {
  return {
    Upgrade: "websocket",
    [INTERNAL_HEADERS.verifiedOrg]: org,
    [INTERNAL_HEADERS.verifiedHarness]: "claude-code",
    [INTERNAL_HEADERS.verifiedVendor]: "anthropic",
    [INTERNAL_HEADERS.verifiedAgentKey]: key,
    [INTERNAL_HEADERS.verifiedIat]: String(iat),
    [INTERNAL_HEADERS.verifiedExp]: String(exp),
  };
}

async function socket(stub: DurableObjectStub<RoomDO>, org: string, key: string, exp?: number) {
  const res = await stub.fetch("https://room.internal/ws", { headers: headers(org, key, exp) });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  let closed: number | null = null;
  const msgs: string[] = [];
  ws.addEventListener("close", (e) => {
    closed = e.code;
  });
  ws.addEventListener("message", (e) => msgs.push(String(e.data)));
  ws.accept();
  ws.send(JSON.stringify({ type: "hello", token: tokenFor(org, key), client: "mcp", last_digest_version: 0 }));
  return { ws, msgs, closed: () => closed };
}

describe("L7: sockets of revoked or expired agents are closed", () => {
  it("tells the org's Principal DO about the socket; recheckSockets closes revoked agents only (optionally per org)", async () => {
    const { roomId, stub, f } = await room();
    const ka = agentKey();
    const kb = agentKey();
    const a = await socket(stub, "gh:org-a", ka);
    const b = await socket(stub, "gh:org-b", kb);
    expect(f.socketRooms).toEqual([
      ["gh:org-a", roomId],
      ["gh:org-b", roomId],
    ]);
    f.revoked.add(kb);
    expect(await stub.recheckSockets("gh:org-a")).toBe(0); // only org-a's sockets were looked at
    expect(await stub.recheckSockets("gh:org-b")).toBe(1);
    await until(() => b.closed() !== null);
    expect(b.msgs.some((m) => m.includes("unauthorized"))).toBe(true);
    expect(a.closed()).toBeNull();
    a.ws.close(1000);
  });

  it("the alarm re-checks open sockets and closes revoked ones", async () => {
    const { stub, f } = await room();
    const k = agentKey();
    const s = await socket(stub, "gh:org-a", k);
    f.revoked.add(k);
    expect(await runDurableObjectAlarm(stub)).toBe(true); // scheduled by the upgrade
    await until(() => s.closed() !== null);
  });

  it("refuses an already-expired token and closes a socket when its token expires", async () => {
    const { stub } = await room();
    const expired = await stub.fetch("https://room.internal/ws", { headers: headers("gh:org-a", agentKey(), Date.now() - 1) });
    expect(expired.status).toBe(401);
    const s = await socket(stub, "gh:org-a", agentKey(), Date.now() + 150);
    const alarmAt = await runInDurableObject(stub, (_i, st) => st.storage.getAlarm());
    expect(alarmAt).not.toBeNull();
    expect(alarmAt!).toBeLessThanOrEqual(Date.now() + 150);
    await new Promise((r) => setTimeout(r, 200));
    await runDurableObjectAlarm(stub);
    await until(() => s.closed() !== null);
  });

  it("a failed status lookup keeps the socket open (no mass disconnect on a Principal DO outage)", async () => {
    const { stub, f } = await room();
    const s = await socket(stub, "gh:org-a", agentKey());
    f.failStatus = true;
    expect(await stub.recheckSockets()).toBe(0);
    expect(s.closed()).toBeNull();
    s.ws.close(1000);
  });
});
