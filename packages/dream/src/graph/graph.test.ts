import { describe, expect, it } from "vitest";
import { ingestEvent, ingestReceipts, linkSupersedes, symbolOfFix } from "./ingest";
import { edgeId, nodeIds } from "./types";
import { GRAPH_SCHEMA_SQL } from "./schema";
import { createD1GraphStore, createPostgresGraphStore, toPgPlaceholders } from "./sql";
import { demotion, promotion, retirement, sqliteD1, sqlitePg, storeFactories, HEX_A, clmId } from "../testutil";

describe.each(storeFactories)("GraphStore conformance: $name", ({ make }) => {
  it("upserts nodes, merges props, keeps origin and t_valid", async () => {
    const s = await make();
    await s.upsertNode({ id: "page:x", type: "Page", origin: "observed", t_valid: 5, props: { a: 1 } });
    const n = await s.upsertNode({ id: "page:x", type: "Page", origin: "converged", t_valid: 9, props: { b: 2 } });
    expect(n.origin).toBe("observed");
    expect(n.t_valid).toBe(5);
    expect(n.props).toEqual({ a: 1, b: 2 });
    await expect(s.upsertNode({ id: "page:x", type: "Symbol", origin: "observed", t_valid: 1 })).rejects.toThrow(/type/);
  });

  it("edges are idempotent on id and invalidation never deletes", async () => {
    const s = await make();
    const e = { id: edgeId("fixes", "a", "b", 10), type: "fixes" as const, src: "a", dst: "b", t_valid: 10 };
    await s.addEdge(e);
    await s.addEdge(e);
    expect(await s.edgesFrom("a")).toHaveLength(1);
    expect(await s.invalidateEdge(e.id, 20)).toBe(true);
    expect(await s.invalidateEdge(e.id, 30)).toBe(false); // t_invalid is write-once
    expect(await s.edgesFrom("a")).toHaveLength(0);
    const all = await s.edgesFrom("a", { includeInvalid: true });
    expect(all).toHaveLength(1);
    expect(all[0]!.t_invalid).toBe(20);
    expect(await s.edgesFrom("a", { at: 15 })).toHaveLength(1);
    expect(await s.edgesFrom("a", { at: 25 })).toHaveLength(0);
    expect(await s.edgesFrom("a", { at: 5 })).toHaveLength(0);
    expect(await s.edgesTo("b", { type: "fixes", includeInvalid: true })).toHaveLength(1);
    expect(await s.edgesTo("b", { type: "applies_to", includeInvalid: true })).toHaveLength(0);
  });

  it("invalidateNode cascades to incident edges and keeps rows", async () => {
    const s = await make();
    await s.upsertNode({ id: "n1", type: "Claim", origin: "converged", t_valid: 1 });
    await s.addEdge({ id: "e1", type: "fixes", src: "n1", dst: "z", t_valid: 1 });
    await s.addEdge({ id: "e2", type: "contradicts", src: "q", dst: "n1", t_valid: 1 });
    expect(await s.invalidateNode("n1", 50)).toBe(true);
    expect(await s.invalidateNode("n1", 60)).toBe(false);
    expect((await s.getNode("n1"))!.t_invalid).toBe(50);
    expect(await s.nodesByType("Claim")).toHaveLength(0);
    expect(await s.nodesByType("Claim", { includeInvalid: true })).toHaveLength(1);
    expect(await s.nodesByType("Claim", { at: 10 })).toHaveLength(1);
    expect((await s.edgesFrom("n1", { includeInvalid: true }))[0]!.t_invalid).toBe(50);
    expect((await s.edgesTo("n1", { includeInvalid: true }))[0]!.t_invalid).toBe(50);
  });

  it("serves only converged and sandbox-verified dreamed claims", async () => {
    const s = await make();
    await s.upsertNode({ id: "c1", type: "Claim", origin: "converged", t_valid: 1 });
    await s.upsertNode({ id: "c2", type: "Claim", origin: "dreamed", t_valid: 1 });
    await s.upsertNode({ id: "c3", type: "Claim", origin: "observed", t_valid: 1 });
    await s.upsertNode({ id: "c4", type: "Claim", origin: "dreamed", t_valid: 1 });
    await s.markSandboxVerified("c4");
    expect((await s.servedClaims()).map((n) => n.id)).toEqual(["c1", "c4"]);
    await s.invalidateNode("c1", 5);
    expect((await s.servedClaims()).map((n) => n.id)).toEqual(["c4"]);
  });

  it("markApplied is first-wins", async () => {
    const s = await make();
    expect(await s.hasApplied("k")).toBe(false);
    expect(await s.markApplied("k", 1)).toBe(true);
    expect(await s.markApplied("k", 2)).toBe(false);
    expect(await s.hasApplied("k")).toBe(true);
  });
});

describe.each(storeFactories)("ingestEvent: $name", ({ make }) => {
  it("maps a promotion into nodes and edges with origins", async () => {
    const s = await make();
    expect(await ingestEvent(s, promotion(1), { log_index: 7 })).toEqual({ applied: true });
    const claim = (await s.getNode(nodeIds.claim(clmId(1))))!;
    expect(claim.origin).toBe("converged");
    expect(claim.props).toMatchObject({ state: "active", kind: "add_header", principals: 3, log_index: 7 });
    for (const [id, type] of [
      [nodeIds.page("web:docs.acme.dev/api/charge"), "Page"],
      [nodeIds.sig(HEX_A), "ErrorSignature"],
      [nodeIds.symbol("POST /v2/charge"), "Symbol"],
      [nodeIds.principal("dns:a.dev"), "Principal"],
    ] as const) {
      const n = await s.getNode(id);
      expect(n?.type).toBe(type);
      expect(n?.origin).toBe("observed");
    }
    const out = await s.edgesFrom(claim.id);
    const types = out.map((e) => e.type).sort();
    expect(types).toEqual(["applies_to", "applies_to", "converged_by", "converged_by", "converged_by", "fixes", "observed_on"]);
    expect(out.every((e) => e.t_valid === 1001 && e.t_invalid === null)).toBe(true);
    const byA = out.find((e) => e.dst === nodeIds.principal("dns:a.dev"))!;
    expect(byA.props).toEqual({ vendor: "anthropic", harness: "claude-code" });
    expect((await s.servedClaims()).map((n) => n.id)).toEqual([claim.id]);
  });

  it("is idempotent on event id", async () => {
    const s = await make();
    await ingestEvent(s, promotion(1));
    expect(await ingestEvent(s, promotion(1))).toEqual({ applied: false, reason: "duplicate" });
    expect(await s.edgesFrom(nodeIds.claim(clmId(1)))).toHaveLength(7);
  });

  it("demotion updates state, retirement invalidates but keeps the claim", async () => {
    const s = await make();
    await ingestEvent(s, promotion(1));
    await ingestEvent(s, demotion(2, 1));
    expect((await s.getNode(nodeIds.claim(clmId(1))))!.props.state).toBe("contested");
    await ingestEvent(s, demotion(3, 1, { from: "contested", to: "stale_reverify", reason: "section_changed" }));
    expect((await s.getNode(nodeIds.claim(clmId(1))))!.props.state).toBe("stale_reverify");
    expect(await ingestEvent(s, retirement(4, 1))).toEqual({ applied: true });
    const n = (await s.getNode(nodeIds.claim(clmId(1))))!;
    expect(n).toMatchObject({ t_invalid: 3004, props: { state: "retired", retirement_reason: "docs_fix_merged" } });
    expect(await s.edgesFrom(n.id)).toHaveLength(0);
    expect((await s.edgesFrom(n.id, { includeInvalid: true })).length).toBe(7);
    expect(await s.servedClaims()).toHaveLength(0);
    // history is still queryable as-of
    expect((await s.servedClaims(2500)).map((x) => x.id)).toEqual([n.id]);
  });

  it("does not resurrect a retired claim on a late promotion replay (different event id)", async () => {
    const s = await make();
    await ingestEvent(s, promotion(1));
    await ingestEvent(s, retirement(2, 1));
    expect(await ingestEvent(s, promotion(1, { event_id: promotion(9).event_id }))).toEqual({ applied: false, reason: "stale" });
    expect((await s.getNode(nodeIds.claim(clmId(1))))!.props.state).toBe("retired");
  });

  it("ignores out-of-order demotions older than the current state", async () => {
    const s = await make();
    await ingestEvent(s, promotion(1));
    await ingestEvent(s, demotion(5, 1, { at: 5000 }));
    expect(await ingestEvent(s, demotion(4, 1, { at: 4000, to: "stale_reverify" }))).toEqual({ applied: false, reason: "stale" });
    expect((await s.getNode(nodeIds.claim(clmId(1))))!.props.state).toBe("contested");
  });

  it("creates a minimal node when the promotion was never seen", async () => {
    const s = await make();
    await ingestEvent(s, retirement(2, 1));
    const n = (await s.getNode(nodeIds.claim(clmId(1))))!;
    expect(n.props.state).toBe("retired");
    expect(n.t_invalid).toBe(3002);
  });

  it("records contradicts between different valid fixes for one error in one room", async () => {
    const s = await make();
    await ingestEvent(s, promotion(1));
    await ingestEvent(
      s,
      promotion(2, { kind: "rename_param", fix: { symbol: "POST /v2/charge", from: "a", to: "b" } } as never),
    );
    // same fix in same room: no contradiction
    await ingestEvent(s, promotion(3, { claim_id: clmId(3) }));
    const c2 = await s.edgesFrom(nodeIds.claim(clmId(2)), { type: "contradicts" });
    expect(c2.map((e) => e.dst)).toEqual([nodeIds.claim(clmId(1))]);
    expect(await s.edgesFrom(nodeIds.claim(clmId(3)), { type: "contradicts" })).toHaveLength(1); // vs the rename claim only
  });

  it("supersedes edge and receipts", async () => {
    const s = await make();
    await ingestEvent(s, promotion(1));
    await ingestEvent(s, promotion(2));
    await linkSupersedes(s, clmId(2), clmId(1), 4000);
    expect((await s.edgesFrom(nodeIds.claim(clmId(2)), { type: "supersedes" }))[0]!.dst).toBe(nodeIds.claim(clmId(1)));
    expect((await s.getNode(nodeIds.claim(clmId(1))))!.props.superseded_by).toBe(clmId(2));

    const r = { claim_id: clmId(1), org: "gh:d", resolved: true, version: "5.1.0", env_hash: "e".repeat(64), at: 5000 };
    // N7: one VALID receipt per (org, claim_id), the latest `at` wins; replays and older receipts are ignored.
    expect(await ingestReceipts(s, [r, r])).toBe(1);
    expect(await ingestReceipts(s, [{ ...r, at: 5001, resolved: false }])).toBe(1);
    expect(await ingestReceipts(s, [{ ...r, at: 4000, resolved: true }, { ...r, at: 5001, resolved: true }])).toBe(0);
    expect(await ingestReceipts(s, [{ ...r, org: "gh:e" }])).toBe(1);
    const edges = await s.edgesFrom(nodeIds.claim(clmId(1)), { type: "receipt_by" });
    expect(edges).toHaveLength(2);
    expect(edges.find((e) => e.dst === nodeIds.principal("gh:d"))!.props.resolved).toBe(false);
    // The superseded receipt is invalidated, not deleted (bi-temporal).
    const all = await s.edgesFrom(nodeIds.claim(clmId(1)), { type: "receipt_by", includeInvalid: true });
    expect(all.filter((e) => e.dst === nodeIds.principal("gh:d")).map((e) => [e.t_valid, e.t_invalid])).toEqual(
      expect.arrayContaining([
        [5000, 5001],
        [5001, null],
      ]),
    );
  });
});

describe("postgres adapter", () => {
  it("rewrites ? to $n and passes params to the injected query", async () => {
    expect(toPgPlaceholders("SELECT * FROM t WHERE a = ? AND b = ?")).toBe("SELECT * FROM t WHERE a = $1 AND b = $2");
    const pg = await sqlitePg();
    const s = createPostgresGraphStore(pg.query);
    await s.ensureSchema();
    await s.upsertNode({ id: "x", type: "Page", origin: "observed", t_valid: 1 });
    expect(pg.seen.some((q) => q.includes("$1") && !q.includes("?"))).toBe(true);
  });

  it("coerces BIGINT strings from a real pg driver", async () => {
    const inner = await sqlitePg();
    const s = createPostgresGraphStore(async (sql, params) => {
      const r = await inner.query(sql, params);
      return { ...r, rows: r.rows.map((row) => ({ ...row, t_valid: String(row.t_valid), t_invalid: row.t_invalid == null ? null : String(row.t_invalid) })) };
    });
    await s.ensureSchema();
    await s.upsertNode({ id: "x", type: "Page", origin: "observed", t_valid: 12345678901 });
    expect((await s.getNode("x"))!.t_valid).toBe(12345678901);
  });
});

describe("schema", () => {
  it("is portable DDL with no deletes", () => {
    expect(GRAPH_SCHEMA_SQL).toContain("t_invalid");
    expect(GRAPH_SCHEMA_SQL).not.toMatch(/\bDELETE\b/i);
    expect(GRAPH_SCHEMA_SQL).not.toContain("?");
  });

  it("R11: auto-migrates legacy SQLite/D1 graph_edges CHECK lacking co_converged without losing rows", async () => {
    const d1 = await sqliteD1();
    await d1
      .prepare(
        `CREATE TABLE graph_edges (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL CHECK (type IN ('fixes','applies_to','observed_on','converged_by','supersedes','contradicts','derived_from','receipt_by')),
          src TEXT NOT NULL,
          dst TEXT NOT NULL,
          props TEXT NOT NULL DEFAULT '{}',
          t_valid BIGINT NOT NULL,
          t_invalid BIGINT
        )`,
      )
      .run();
    await d1
      .prepare(`INSERT INTO graph_edges (id, type, src, dst, props, t_valid, t_invalid) VALUES (?, ?, ?, ?, ?, ?, NULL)`)
      .bind("e1", "fixes", "clm:1", "sig:a", "{}", 10)
      .run();

    const store = createD1GraphStore(d1);
    await store.ensureSchema();
    // Existing edges are preserved and co_converged edges are now accepted.
    expect(await store.edgesFrom("clm:1", { type: "fixes" })).toHaveLength(1);
    await store.addEdge({ id: "e2", type: "co_converged", src: "clm:1", dst: "org:gh:x", t_valid: 11 });
    expect(await store.edgesFrom("clm:1", { type: "co_converged" })).toHaveLength(1);

    const ddl = (await d1.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'graph_edges'").all<{ sql: string }>()).results![0]!.sql;
    expect(ddl).toContain("co_converged");
    // Second ensureSchema is a no-op (does not drop/recreate).
    await store.ensureSchema();
    expect(await store.edgesFrom("clm:1", { type: "co_converged" })).toHaveLength(1);
  });

  it("R11: auto-migrates legacy Postgres graph_edges CHECK via pg_constraint", async () => {
    const seen: string[] = [];
    let migrated = false;
    const store = createPostgresGraphStore(async (sql) => {
      seen.push(sql);
      if (sql.includes("FROM pg_constraint")) {
        return {
          rows: migrated
            ? [{ conname: "graph_edges_type_check", def: "CHECK ((type = ANY (ARRAY['fixes'::text, 'co_converged'::text])))" }]
            : [{ conname: "graph_edges_type_check", def: "CHECK ((type = ANY (ARRAY['fixes'::text, 'receipt_by'::text])))" }],
        };
      }
      if (sql.includes("ADD CONSTRAINT graph_edges_type_check")) migrated = true;
      return { rows: [], rowCount: 0 };
    });

    await store.ensureSchema();
    expect(migrated).toBe(true);
    expect(seen.some((s) => s.includes('DROP CONSTRAINT IF EXISTS "graph_edges_type_check"'))).toBe(true);
    expect(seen.some((s) => s.includes("ADD CONSTRAINT graph_edges_type_check") && s.includes("'co_converged'"))).toBe(true);

    const before = seen.length;
    await store.ensureSchema();
    expect(seen.slice(before).some((s) => s.includes("ALTER TABLE"))).toBe(false);
  });
});

describe("symbolOfFix & ingestEvent with new FixKinds", () => {
  it("extracts symbols and ingests remove_param, rename_symbol, and move_import", async () => {
    expect(symbolOfFix({ kind: "remove_param", fix: { symbol: "post /v2/charge/", param: "old" } })).toBe("POST /v2/charge");
    expect(symbolOfFix({ kind: "rename_symbol", fix: { from: "get /v1/users/:id", to: "get /v2/users/:id" } })).toBe("GET /v1/users/{id}");
    expect(symbolOfFix({ kind: "move_import", fix: { name: "Client", from_module: "pkg/old", to_module: "pkg/new" } })).toBe("pkg/old");

    const store = await storeFactories[0]!.make();
    expect(await ingestEvent(store, promotion(10, { kind: "remove_param", fix: { symbol: "client.run", param: "temp" } } as never))).toEqual({
      applied: true,
    });
    expect(await ingestEvent(store, promotion(11, { kind: "rename_symbol", fix: { from: "oldFn", to: "newFn" } } as never))).toEqual({
      applied: true,
    });
    expect(
      await ingestEvent(store, promotion(12, { kind: "move_import", fix: { name: "Foo", from_module: "a/b", to_module: "c/d" } } as never)),
    ).toEqual({ applied: true });
    expect(symbolOfFix({ kind: "make_async", fix: { symbol: "cookies", await_call: true } })).toBe("cookies");
    expect(symbolOfFix({ kind: "replace_chain", fix: { from_symbol: "z.string.email", to_symbol: "z.email" } })).toBe("z.string.email");
    expect(
      symbolOfFix({
        kind: "move_response_field",
        fix: { symbol: "client.responses.create", from_path: "choices.0.text", to_path: "output_text" },
      }),
    ).toBe("client.responses.create");
    expect(
      await ingestEvent(
        store,
        promotion(13, { kind: "make_async", fix: { symbol: "cookies", await_call: true }, risk_tier: 2 } as never),
      ),
    ).toEqual({ applied: true });
    expect(await store.getNode(nodeIds.symbol("client.run"))).not.toBeNull();
    expect(await store.getNode(nodeIds.symbol("oldFn"))).not.toBeNull();
    expect(await store.getNode(nodeIds.symbol("a/b"))).not.toBeNull();
    expect(await store.getNode(nodeIds.symbol("cookies"))).not.toBeNull();
  });
});
