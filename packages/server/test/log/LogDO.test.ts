import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { canonicalJson, sha256Hex, verifyConsistencyProof, verifyInclusionProof, verifyTreeHead } from "@cm/shared";
import type { PromotionEvent, ReputationRunRecord } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { LogDO } from "../../src/log/LogDO";
import { leafHash, rootFromLeaves, verifyInclusion } from "@cm/shared";

const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const claimId = (n: number) => "clm_" + "0".repeat(24) + CROCK[Math.floor(n / 32) % 32] + CROCK[n % 32];
const ev = (n: number, claim = n): PromotionEvent => ({
  type: "retirement",
  event_id: `evt_${n}`,
  room: "web:docs.example.com/x",
  claim_id: claimId(claim),
  cluster_id: "c1",
  at: 1000 + n,
  digest_version: n,
  from: "active",
  to: "retired",
  reason: "superseded",
});
let seq = 0;
const stub = () => env.LOG.get(env.LOG.idFromName("log:test-" + seq++));
const op = (n: number) => `op_${String(n).padStart(20, "0")}`;

describe("LogDO", () => {
  it("empty head is signed", async () => {
    const s = stub();
    const h = await s.head();
    expect(h.tree_size).toBe(0);
    expect(h.root).toBe(await sha256Hex(""));
    expect(await verifyTreeHead(h)).toBe(true);
  });

  it("appends in order; proofs verify against reference root for every entry", async () => {
    const s = stub();
    const hashes: string[] = [];
    for (let i = 0; i < 37; i++) {
      const r = await s.append(ev(i), op(i));
      expect(r.index).toBe(i);
      hashes.push(await leafHash(canonicalJson(ev(i))));
      expect(r.root).toBe(await rootFromLeaves(hashes));
    }
    const head = await s.head();
    expect(head.tree_size).toBe(37);
    for (let i = 0; i < 37; i++) {
      const p = await s.proof(claimId(i));
      expect(p.leaf_index).toBe(i);
      expect(p.tree_size).toBe(37);
      expect(p.root).toBe(head.root);
      expect(p.leaf_hash).toBe(hashes[i]);
      expect(await verifyInclusion(p.leaf_hash, p.leaf_index, p.tree_size, p.audit_path, p.root)).toBe(true);
      if (p.audit_path.length) {
        const bad = [...p.audit_path];
        bad[0] = bad[0]!.replace(/^./, (c) => (c === "0" ? "1" : "0"));
        expect(await verifyInclusion(p.leaf_hash, i, 37, bad, p.root)).toBe(false);
      }
    }
  });

  it("opId retry is idempotent and returns the original root", async () => {
    const s = stub();
    const a = await s.append(ev(1), op(1));
    await s.append(ev(2), op(2));
    const again = await s.append(ev(1), op(1));
    expect(again).toEqual(a);
    expect((await s.head()).tree_size).toBe(2);
    const concurrent = await Promise.all([s.append(ev(3), op(3)), s.append(ev(3), op(3))]);
    expect(concurrent[0]).toEqual(concurrent[1]);
    expect((await s.head()).tree_size).toBe(3);
  });

  it("proof targets the latest entry for a claim; unknown claim rejects", async () => {
    const s = stub();
    await s.append(ev(0, 5), op(0));
    await s.append(ev(1, 6), op(1));
    await s.append(ev(2, 5), op(2));
    expect((await s.proof(claimId(5))).leaf_index).toBe(2);
    // Call the instance directly: a rejection across the RPC boundary surfaces as an unhandled error in vitest.
    await runInDurableObject(s, async (inst: LogDO) => {
      await expect(inst.proof(claimId(9))).rejects.toThrow(/no log entry/);
    });
  });

  it("entry() returns stored events or null", async () => {
    const s = stub();
    await s.append(ev(0), op(0));
    const e = await s.entry(0);
    expect(e?.event).toEqual(ev(0));
    expect(e?.leaf_hash).toBe(await leafHash(canonicalJson(ev(0))));
    expect(await s.entry(1)).toBeNull();
    expect(await s.entry(-1)).toBeNull();
  });

  it("publishRoot signs, records and hands the head to the publisher; state survives in SQLite", async () => {
    const s = stub();
    await s.append(ev(0), op(0));
    const calls: number[] = [];
    await runInDurableObject(s, async (inst: LogDO, state) => {
      inst.publishHook = async (h) => void calls.push(h.tree_size);
      const { head, payload, published } = await inst.publishRoot();
      expect(published).toBe(true);
      expect(JSON.parse(payload)).toEqual(head);
      expect(await verifyTreeHead(head, head.log_key)).toBe(true);
      expect(state.storage.sql.exec("SELECT tree_size, sig, delivered FROM published").one()).toEqual({ tree_size: 1, sig: head.sig, delivered: 1 });
      // Tree must be reproducible from stored nodes only: wipe nothing, just check node count is O(n).
      expect(state.storage.sql.exec("SELECT COUNT(*) AS c FROM nodes").one()).toEqual({ c: 1 });
    });
    expect(calls).toEqual([1]);
  });

  it("a failed publication is recorded and retried on an alarm", async () => {
    const s = stub();
    await s.append(ev(0), op(0));
    await runInDurableObject(s, async (inst: LogDO, state) => {
      let fail = true;
      const seen: number[] = [];
      inst.publishHook = async (h) => {
        seen.push(h.tree_size);
        if (fail) throw new Error("witness down");
      };
      const r = await inst.publishRoot();
      expect(r.published).toBe(false);
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(state.storage.sql.exec("SELECT delivered FROM published").one()).toEqual({ delivered: 0 });
      fail = false;
      await inst.alarm();
      expect(seen).toEqual([1, 1]);
      expect(state.storage.sql.exec("SELECT delivered FROM published").one()).toEqual({ delivered: 1 });
    });
  });

  it("without a publisher, publishRoot still records the signed head (pull-based publication)", async () => {
    const s = stub();
    await runInDurableObject(s, async (inst: LogDO) => {
      expect(inst.publishHook).toBeNull();
      const r = await inst.publishRoot();
      expect(r.published).toBe(false);
      expect(await verifyTreeHead(r.head)).toBe(true);
    });
  });

  it("fails closed without LOG_SIGNING_KEY: head, consistency and publishRoot throw; append still works", async () => {
    const s = stub();
    await runInDurableObject(s, async (inst: LogDO) => {
      (inst as unknown as { env: unknown }).env = { ...env, LOG_SIGNING_KEY: undefined };
      await expect(inst.head()).rejects.toThrow(/LOG_SIGNING_KEY/);
      await expect(inst.consistency(0, 0)).rejects.toThrow(/LOG_SIGNING_KEY/);
      await expect(inst.publishRoot()).rejects.toThrow(/LOG_SIGNING_KEY/);
      (inst as unknown as { env: unknown }).env = { ...env, LOG_SIGNING_KEY: "not-a-key" };
      await expect(inst.head()).rejects.toThrow(/LOG_SIGNING_KEY/);
      expect((await inst.append(ev(0), op(0))).index).toBe(0);
    });
  });

  it("consistency proofs between every pair of stored sizes verify against signed heads", async () => {
    const s = stub();
    const heads = [await s.head()];
    for (let i = 0; i < 13; i++) {
      await s.append(ev(i), op(i));
      heads.push(await s.head());
    }
    for (let n = 0; n <= 13; n++) {
      for (let m = 0; m <= n; m++) {
        const p = await s.consistency(m, n);
        expect(p).not.toBeNull();
        expect(p!.from_root).toBe(heads[m]!.root);
        expect(p!.to_root).toBe(heads[n]!.root);
        expect(await verifyConsistencyProof(p!), `${m}->${n}`).toBe(true);
      }
    }
    expect(await s.consistency(3, 14)).toBeNull();
    expect(await s.consistency(5, 4)).toBeNull();
    expect(await s.consistency(-1, 4)).toBeNull();
    expect(await s.consistency(1.5, 4)).toBeNull();
  });

  it("stores O(n) nodes and O(log n) proof size at larger n", async () => {
    const s = stub();
    for (let i = 0; i < 100; i++) await s.append(ev(i, i), op(i));
    const p = await s.proof(claimId(37));
    expect(p.audit_path.length).toBeLessThanOrEqual(7);
    expect(await verifyInclusion(p.leaf_hash, p.leaf_index, p.tree_size, p.audit_path, p.root)).toBe(true);
  });
});

describe("LogDO.appendAudit (reputation overrides, H5 / M5)", () => {
  const rec = (over: Record<string, unknown> = {}) => ({
    type: "reputation_override" as const,
    event_id: "evt_01HZY0000000000000000000AB",
    org: "dns:acme.dev",
    source: "admin" as const,
    score: 0.5,
    cluster: "c:00000000000000a1",
    prev_score: null,
    prev_cluster: null,
    at: 1000,
    ...over,
  });

  it("appends to the same tree as promotion events, idempotently per opId, and proves inclusion by event_id", async () => {
    const s = stub();
    await s.append(ev(0), op(0));
    const r = await s.appendAudit(rec(), "rep:dns:acme.dev:op_1");
    expect(r.index).toBe(1);
    // R12: identical retry returns the original entry; a different record body under the same opId rejects.
    expect(await s.appendAudit(rec(), "rep:dns:acme.dev:op_1")).toEqual(r);
    await runInDurableObject(s, async (inst: LogDO) => {
      await expect(inst.appendAudit(rec({ score: 0.9 }), "rep:dns:acme.dev:op_1")).rejects.toThrow("op_conflict");
    });
    const e = await s.entry(1);
    expect(e!.event).toEqual(rec());
    expect(e!.leaf_hash).toBe(await leafHash(canonicalJson(rec())));
    const p = await s.findProof(rec().event_id);
    expect(p!.leaf_index).toBe(1);
    expect(await verifyInclusion(p!.leaf_hash, p!.leaf_index, p!.tree_size, p!.audit_path, p!.root)).toBe(true);
    expect((await s.head()).tree_size).toBe(2);
  });

  it("refuses malformed records and drops unknown fields", async () => {
    const s = stub();
    // Called in the DO (not over the stub) so the expected rejections do not surface as unhandled RPC errors.
    await runInDurableObject(s, async (i: LogDO) => {
      for (const bad of [
        rec({ type: "promotion" }),
        rec({ source: "nightly" }),
        rec({ org: "dns:BAD" }),
        rec({ score: 2 }),
        rec({ cluster: "Bad Cluster" }),
        rec({ event_id: "x" }),
      ])
        await expect(i.appendAudit(bad as never, "rep:x:" + Math.random())).rejects.toThrow("bad_record");
      await i.appendAudit({ ...rec(), extra: "nope" } as never, "rep:extra");
      expect((await i.entry(0))!.event).toEqual(rec());
    });
  });

  it("R2: proofs(claimIds) returns consistent batch proofs and omits missing claims", async () => {
    const s = stub();
    expect(await s.proofs([claimId(1)])).toEqual({});
    await s.append(ev(0, 1), op(0));
    await s.append(ev(1, 2), op(1));
    await s.append(ev(2, 1), op(2));
    const head = await s.head();
    const batch = await s.proofs([claimId(1), claimId(2), claimId(99), claimId(1)]);
    expect(Object.keys(batch).sort()).toEqual([claimId(1), claimId(2)].sort());
    expect(batch[claimId(1)]!.leaf_index).toBe(2);
    expect(batch[claimId(2)]!.leaf_index).toBe(1);
    for (const p of Object.values(batch)) {
      expect(p.tree_size).toBe(head.tree_size);
      expect(p.root).toBe(head.root);
      expect(await verifyInclusionProof(p, head.root)).toBe(true);
    }
    expect(await s.proofs([])).toEqual({});
  });

  it("R4: appendAudit accepts ReputationRunRecord and rejects malformed ones", async () => {
    const s = stub();
    const run: ReputationRunRecord = {
      type: "reputation_run",
      event_id: "evt_01HZY0000000000000000000AC",
      edges_hash: "a".repeat(64),
      edge_count: 4,
      principal_count: 3,
      founders: ["dns:f1.dev", "gh:f2"],
      at: 2000,
    };
    const r = await s.appendAudit(run, "run:1");
    expect(r.index).toBe(0);
    const p = await s.findProof(run.event_id);
    expect(p).not.toBeNull();
    expect(p!.event).toEqual(run);
    expect(await verifyInclusionProof(p!)).toBe(true);
    await runInDurableObject(s, async (i: LogDO) => {
      await expect(i.appendAudit({ ...run, edges_hash: "bad" }, "run:bad")).rejects.toThrow("bad_record");
      await expect(i.appendAudit({ ...run, edge_count: -1 }, "run:bad2")).rejects.toThrow("bad_record");
    });
  });
});
