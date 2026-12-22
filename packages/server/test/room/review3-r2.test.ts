/**
 * Review 3 residual & Wave B regression tests (R4, R5, R6, R8, R11, R12, R14, R15, new FixKinds, exit_code evidence).
 */
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  STAGED_TTL_MS,
  canonicalJson,
  logShardFor,
  logShardName,
  opId,
  overrideLogOpId,
  principalName,
  sha256Hex,
  verifyInclusionProof,
  type Claim,
  type LogEntry,
  type PromotionRecord,
  type ReputationRunRecord,
} from "@cm/shared";
import { describe, expect, it, vi } from "vitest";
import { EventDeliveryError } from "../../src/adapters/events";
import type { PrincipalDO } from "../../src/principal/PrincipalDO";
import {
  MAX_OUTBOX_PERMANENT_ATTEMPTS,
  MAX_REAGGREGATE_REP_LOOKUPS,
  MAX_REAGGREGATE_STATUS_LOOKUPS,
  type RoomDO,
} from "../../src/room/RoomDO";
import { SCHEMA_VERSION, migrate } from "../../src/room/schema";
import { RoomsService } from "../../src/rooms-service";
import { addHeaderClaim, agentKey, ENV_A, fakeDeps, freshRoom, install, receipt, signed, sql, stageAll } from "./helpers";

vi.mock("../../src/adapters/cache", () => ({ purgeDigest: vi.fn(async () => {}) }));
vi.mock("../../src/adapters/events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/adapters/events")>();
  return {
    ...actual,
    emitEvent: vi.fn(async () => {}),
    emitReceipts: vi.fn(async () => {}),
    emitCandidates: vi.fn(async () => {}),
  };
});

const PARTS: Array<[string, string]> = [
  ["gh:org-a", "anthropic"],
  ["gh:org-b", "openai"],
  ["gh:org-c", "anthropic"],
];

async function room(setup?: (f: ReturnType<typeof fakeDeps>) => void) {
  const r = freshRoom();
  const f = fakeDeps();
  setup?.(f);
  await install(r.stub, f);
  return { ...r, f };
}

describe("R4: RoomsService.computeReputation logs ReputationRunRecord & restricts failureStats", () => {
  it("commits edges_hash, counts, and sorted founders to the transparency log", async () => {
    const svc = new RoomsService(createExecutionContext(), { ...env, FOUNDING_PRINCIPALS: "gh:f2,dns:f1.dev" });
    const log = env.LOG.get(env.LOG.idFromName(logShardName(logShardFor(""))));
    const before = (await log.head()).tree_size;
    const edges = [{ rater: "dns:f1.dev", ratee: "gh:f2", positive: 4, negative: 0 }];
    const principals = ["dns:f1.dev", "gh:f2"];
    const out = await svc.computeReputation(edges, principals);
    expect(out["dns:f1.dev"]).toBeDefined();

    const after = (await log.head()).tree_size;
    expect(after).toBe(before + 1);
    const entry = (await log.entry(before)) as LogEntry;
    expect(entry.event.type).toBe("reputation_run");
    const rec = entry.event as ReputationRunRecord;
    expect(rec.founders).toEqual(["dns:f1.dev", "gh:f2"]);
    expect(rec.edge_count).toBe(1);
    expect(rec.principal_count).toBe(2);
    expect(rec.edges_hash).toBe(await sha256Hex(canonicalJson({ edges, principals, founders: ["dns:f1.dev", "gh:f2"] })));
    const proof = await log.findProof(rec.event_id);
    expect(proof).not.toBeNull();
    expect(await verifyInclusionProof(proof!)).toBe(true);
  });

  it("failureStats skips non-allowlisted rooms", async () => {
    const svc = new RoomsService(createExecutionContext(), env);
    expect(await svc.failureStats(["web:evil.example.com/x"])).toEqual([]);
  });
});

describe("R5: schema v8 deduplicates receipts; reaggregate checks reputations first and caps lookups", () => {
  it("schema v8 migration deduplicates duplicate receipts keeping latest at, and upsert updates in place", async () => {
    const { roomId, stub } = await room();
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const claimId = (await stub.digest()).claims[0]!.claim_id;

    // Simulate a pre-v8 table with duplicate (claim_id, principal, env_hash) rows.
    const t0 = Date.now() - 10_000;
    await runInDurableObject(stub, (_i, st) => {
      st.storage.sql.exec("DROP INDEX IF EXISTS receipts_uniq");
      st.storage.sql.exec("UPDATE meta SET v = '7' WHERE k = 'schema_version'");
      st.storage.sql.exec(
        `INSERT INTO receipts (claim_id, principal, agent_key, resolved, version, env_hash, weight, at, received_at, token_iat)
         VALUES (?, 'gh:org-a', 'k1', 0, '5.1.0', ?, 0.8, ?, ?, 1),
                (?, 'gh:org-a', 'k2', 1, '5.1.0', ?, 0.8, ?, ?, 1)`,
        claimId,
        ENV_A,
        t0,
        t0,
        claimId,
        ENV_A,
        t0 + 1000,
        t0 + 1000,
      );
      expect(migrate(st.storage.sql)).toBe(true);
      expect(SCHEMA_VERSION).toBe(9);
    });
    const migrated = await sql<{ resolved: number; at: number }>(
      stub,
      "SELECT resolved, at FROM receipts WHERE claim_id = ? AND principal = 'gh:org-a'",
      claimId,
    );
    expect(migrated).toEqual([{ resolved: 1, at: t0 + 1000 }]);

    // Upsert with older timestamp does not overwrite; newer timestamp updates in place.
    await stub.receipts([receipt(claimId, "gh:org-a", false, { at: t0 + 500 })], opId());
    await runDurableObjectAlarm(stub);
    expect(await sql<{ resolved: number; at: number }>(stub, "SELECT resolved, at FROM receipts WHERE claim_id = ?", claimId)).toEqual([
      { resolved: 1, at: t0 + 1000 },
    ]);
    await stub.receipts([receipt(claimId, "gh:org-a", false, { at: t0 + 2000 })], opId());
    await runDurableObjectAlarm(stub);
    expect(await sql<{ resolved: number; at: number }>(stub, "SELECT resolved, at FROM receipts WHERE claim_id = ?", claimId)).toEqual([
      { resolved: 0, at: t0 + 2000 },
    ]);
  });

  it("reaggregate skips agentStatus for orgs below COUNTED_SCORE_FLOOR and caps lookups", async () => {
    const { roomId, stub, f } = await room();
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const claimId = (await stub.digest()).claims[0]!.claim_id;
    f.statusCalls.length = 0;

    // Seed receipts directly in SQLite so flushBuffers doesn't call agentStatus first.
    f.reps.set("gh:dust", { score: 0.005, cluster: "c:dust" });
    f.reps.set("gh:zero", { score: 0, cluster: "c:zero" });
    f.reps.set("gh:counted", { score: 0.5, cluster: "c:counted" });
    const repLookups: string[] = [];
    const origRep = f.deps.reputation;
    f.deps.reputation = async (org) => {
      repLookups.push(org);
      return origRep(org);
    };
    await runInDurableObject(stub, async (inst: RoomDO, st) => {
      for (const [i, org] of ["gh:dust", "gh:zero", "gh:counted"].entries()) {
        st.storage.sql.exec(
          `INSERT INTO receipts (claim_id, principal, agent_key, resolved, version, env_hash, weight, at, received_at, token_iat)
           VALUES (?, ?, ?, 0, '5.1.0', ?, 0, ?, ?, 1)`,
          claimId,
          org,
          `k${i}`,
          ENV_A,
          1000 + i,
          1000 + i,
        );
      }
      await (inst as unknown as { reaggregate(ids: string[]): Promise<void> }).reaggregate([claimId]);
    });
    expect(repLookups.sort()).toEqual(["gh:counted", "gh:dust", "gh:zero"]);
    expect(f.statusCalls.map((c) => c.org)).toEqual(["gh:counted"]);
    expect(MAX_REAGGREGATE_REP_LOOKUPS).toBe(128);
    expect(MAX_REAGGREGATE_STATUS_LOOKUPS).toBe(128);
  });
});

describe("R6: single griefer point-pin cannot collapse n === k consensus", () => {
  it("excludes a single point-version pin at n === k = 3 and promotes the wider range", async () => {
    const { roomId, stub } = await room();
    await stub.stage(signed(addHeaderClaim(roomId, { version_range: "5.0.0" }), "gh:griefer", "google"), opId());
    await stub.stage(signed(addHeaderClaim(roomId, { version_range: ">=5.0.0 <6" }), "gh:org-a", "anthropic"), opId());
    await stub.stage(signed(addHeaderClaim(roomId, { version_range: ">=5.0.0 <6" }), "gh:org-b", "openai"), opId());
    await runDurableObjectAlarm(stub);
    const d = await stub.digest();
    expect(d.claims).toHaveLength(1);
    expect(d.claims[0]!.version_range).toBe(">=5.0.0 <6.0.0");
  });
});

describe("R8: PrincipalDO lazy schema", () => {
  it("read methods and stateless startVerification do not create SQLite tables on a fresh DO", async () => {
    const org = `dns:lazy-${Date.now().toString(36)}.dev`;
    const stub = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(org)));
    expect((await stub.info()).verified).toBe(false);
    expect((await stub.reputation()).score).toBe(0);
    expect(await stub.reputationHistory()).toEqual([]);
    expect(await stub.verifyAgent("bad.tok")).toBeNull();
    expect(await stub.agentStatus("A".repeat(43), Date.now())).toEqual({ valid: false });
    await stub.startVerification("dns_txt", "A".repeat(43), opId());
    const tables = await runInDurableObject(stub, (_i, st) =>
      st.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
        )
        .toArray()
        .map((r) => r.name),
    );
    expect(tables).toEqual([]);
  });
});

describe("R11: receipt_outbox dead-letters permanent 400/422 failures after bounded attempts", () => {
  it("moves 422-rejected batches to dead_letter_outbox after MAX_OUTBOX_PERMANENT_ATTEMPTS", async () => {
    const { roomId, stub, f } = await room();
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const claimId = (await stub.digest()).claims[0]!.claim_id;

    f.deps.emitReceipts = async (b) => {
      throw new EventDeliveryError("receipts", b.batch_id, 422);
    };
    await stub.receipts([receipt(claimId, "gh:org-a", true)], opId());
    for (let i = 0; i < MAX_OUTBOX_PERMANENT_ATTEMPTS; i++) await runDurableObjectAlarm(stub);
    expect(await sql(stub, "SELECT * FROM receipt_outbox")).toHaveLength(0);
    const dl = await sql<{ batch_id: string; status: number; attempts: number }>(
      stub,
      "SELECT batch_id, status, attempts FROM dead_letter_outbox",
    );
    expect(dl).toHaveLength(1);
    expect(dl[0]!.status).toBe(422);
    expect(dl[0]!.attempts).toBe(MAX_OUTBOX_PERMANENT_ATTEMPTS);
  });
});

describe("R12: PrincipalDO overrideLogOpId & serialized setReputation", () => {
  it("concurrent setReputation writes keep sequential prev_score/prev_cluster and reject op_conflict in LogDO", async () => {
    const org = `dns:r12-${Date.now().toString(36)}.dev`;
    const stub = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(org)));
    const op1 = opId();
    const op2 = opId();
    await Promise.all([stub.setReputation(0.3, "c:00000000000000a1", op1, "admin"), stub.setReputation(0.7, "c:00000000000000a2", op2, "rpc")]);
    const hist = await stub.reputationHistory();
    expect(hist).toHaveLength(2);
    expect(hist[0]!.prev_score).toBe(0.3);
    expect(hist[0]!.prev_cluster).toBe("c:00000000000000a1");
    expect(hist[1]!.prev_score).toBeNull();
    // Derived opId binds (opId, score, cluster, source) deterministically.
    expect(await overrideLogOpId(op1, 0.3, "c:00000000000000a1", "admin")).not.toBe(
      await overrideLogOpId(op1, 0.9, "c:00000000000000a1", "admin"),
    );
  });
});

describe("R14 & R15: SQL-free freshRoomId and pruning expired candidates", () => {
  it("freshRoomId() returns '(unknown)' without SQL when ctx.id.name is absent", async () => {
    const { stub } = await room();
    const out = await runInDurableObject(stub, (inst: RoomDO) => {
      Object.defineProperty(inst, "ctx", {
        value: { id: { name: undefined }, storage: (inst as unknown as { ctx: DurableObjectState }).ctx.storage },
      });
      return (inst as unknown as { freshRoomId(): string }).freshRoomId();
    });
    expect(out).toBe("(unknown)");
  });

  it("dream() prunes expired promotion_candidates and candidate_commitments once delivered", async () => {
    const { roomId, stub, f } = await room();
    const uncounted = "gh:cand-prune";
    f.reps.set(uncounted, { score: 0, cluster: "c:cand" });
    await stub.stage(signed(addHeaderClaim(roomId), uncounted, "google"), opId());
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    expect(await sql(stub, "SELECT * FROM promotion_candidates")).toHaveLength(1);
    expect(await sql(stub, "SELECT * FROM candidate_commitments")).toHaveLength(1);
    expect(await sql(stub, "SELECT * FROM receipt_outbox")).toHaveLength(0);

    await runInDurableObject(stub, async (inst: RoomDO) => {
      await (inst as unknown as { dream(now: number): Promise<void> }).dream(Date.now() + STAGED_TTL_MS + 10_000);
    });
    expect(await sql(stub, "SELECT * FROM promotion_candidates")).toHaveLength(0);
    expect(await sql(stub, "SELECT * FROM candidate_commitments")).toHaveLength(0);
  });
});

describe("New FixKinds & exit_code evidence", () => {
  it("stages, promotes, and serves remove_param, rename_symbol, move_import and optional exit_code evidence", async () => {
    const cases: Array<{ kind: Claim["kind"]; fix: Claim["fix"]; roomId: string }> = [
      { kind: "remove_param", fix: { symbol: "client.messages.create", param: "temperature" }, roomId: `pkg:npm/anthropic-${Date.now()}` },
      { kind: "rename_symbol", fix: { from: "oldClient.exec", to: "newClient.run" }, roomId: `pkg:npm/sdk-a-${Date.now()}` },
      {
        kind: "move_import",
        fix: { name: "init", from_module: "@sentry/core", to_module: "@sentry/node" },
        roomId: `pkg:npm/sdk-b-${Date.now()}`,
      },
    ];
    for (const c of cases) {
      const stub = env.ROOM.get(env.ROOM.idFromName(c.roomId)) as DurableObjectStub<RoomDO>;
      const f = fakeDeps();
      await install(stub, f);
      const make = () =>
        addHeaderClaim(c.roomId, {
          kind: c.kind,
          fix: c.fix,
          risk_tier: 1,
          evidence: { before_status: 400, after_status: 200, before_exit_code: 2, after_exit_code: 0 },
        } as Partial<Claim>);
      await stageAll(stub, c.roomId, PARTS, () => make());
      await runDurableObjectAlarm(stub);
      const d = await stub.digest();
      expect(d.claims).toHaveLength(1);
      expect(d.claims[0]!.kind).toBe(c.kind);
      expect(d.claims[0]!.fix).toEqual(c.fix);
      expect(d.claims[0]!.evidence).toEqual({
        before_status: 400,
        after_status: 200,
        before_exit_code: 2,
        after_exit_code: 0,
      });
    }
  });
});
