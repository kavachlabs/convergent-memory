/** Test helpers (not exported from the package index). */
import type { PromotionRecord, DemotionRecord, RetirementRecord } from "@cm/shared";
import { MemoryGraphStore } from "./graph/memory";
import { SqlGraphStore, createD1GraphStore, createPostgresGraphStore, type D1Like, type PgQuery } from "./graph/sql";
import type { GraphStore } from "./graph/types";

export const HEX_A = "a".repeat(64);
export const HEX_B = "b".repeat(64);
export const HEX_C = "c".repeat(64);
const ULID = "0123456789ABCDEFGHJKMNPQRS";
export const evtId = (n: number) => "evt_" + ULID.slice(0, 24) + String(n).padStart(2, "0");
export const clmId = (n: number) => "clm_" + ULID.slice(0, 24) + String(n).padStart(2, "0");

export function promotion(n: number, over: Partial<PromotionRecord> = {}): PromotionRecord {
  return {
    type: "promotion",
    event_id: evtId(n),
    room: "web:docs.acme.dev/api/charge",
    claim_id: clmId(n),
    cluster_id: "cl_" + n,
    at: 1000 + n,
    digest_version: n,
    error_sig: HEX_A,
    section_hash: HEX_B,
    version_range: ">=5.0.0 <6",
    risk_tier: 1,
    principals: ["dns:a.dev", "dns:b.dev", "gh:c"],
    vendors: ["anthropic", "openai"],
    trust_clusters: ["t1", "t2"],
    contributions: [
      { org: "dns:a.dev", vendor: "anthropic", harness: "claude-code", agent_key: "k1", staged_claim_id: "s1", sig: "x" },
      { org: "dns:b.dev", vendor: "openai", harness: "codex", agent_key: "k2", staged_claim_id: "s2", sig: "x" },
    ],
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "x-idempotency-key", value_kind: "uuid" },
    ...over,
  } as PromotionRecord;
}

export function demotion(n: number, claim: number, over: Partial<DemotionRecord> = {}): DemotionRecord {
  return {
    type: "demotion",
    event_id: evtId(n),
    room: "web:docs.acme.dev/api/charge",
    claim_id: clmId(claim),
    cluster_id: "cl_" + claim,
    at: 2000 + n,
    digest_version: n,
    from: "active",
    to: "contested",
    reason: "failed_receipts",
    ...over,
  };
}

export function retirement(n: number, claim: number, over: Partial<RetirementRecord> = {}): RetirementRecord {
  return {
    type: "retirement",
    event_id: evtId(n),
    room: "web:docs.acme.dev/api/charge",
    claim_id: clmId(claim),
    cluster_id: "cl_" + claim,
    at: 3000 + n,
    digest_version: n,
    from: "active",
    to: "retired",
    reason: "docs_fix_merged",
    ...over,
  };
}

// --- real SQLite (node:sqlite) behind the D1 and Postgres adapters ---------------------------------

async function openSqlite(): Promise<any> {
  const mod = await import(/* @vite-ignore */ ("node:" + "sqlite") as string);
  return new mod.DatabaseSync(":memory:");
}

export async function sqliteD1(): Promise<D1Like> {
  const db = await openSqlite();
  const stmt = (sql: string, params: unknown[] = []): any => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...params).changes) } }),
  });
  return { prepare: (sql: string) => stmt(sql) };
}

/** pg-shaped query over sqlite: $n -> ?n. Records the SQL it received. */
export async function sqlitePg(): Promise<{ query: PgQuery; seen: string[] }> {
  const db = await openSqlite();
  const seen: string[] = [];
  const query: PgQuery = async (sql, params) => {
    seen.push(sql);
    const s = sql.replace(/\$(\d+)/g, "?$1");
    const st = db.prepare(s);
    if (/^\s*select/i.test(s)) return { rows: st.all(...params) };
    const r = st.run(...params);
    return { rows: [], rowCount: Number(r.changes) };
  };
  return { query, seen };
}

export type StoreFactory = { name: string; make: () => Promise<GraphStore> };
export const storeFactories: StoreFactory[] = [
  { name: "memory", make: async () => new MemoryGraphStore() },
  {
    name: "d1 (sqlite)",
    make: async () => {
      const s = createD1GraphStore(await sqliteD1());
      await s.ensureSchema();
      return s;
    },
  },
  {
    name: "postgres adapter (sqlite behind query())",
    make: async () => {
      const s: SqlGraphStore = createPostgresGraphStore((await sqlitePg()).query);
      await s.ensureSchema();
      return s;
    },
  },
];
