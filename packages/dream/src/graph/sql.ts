import type {
  EdgeQuery,
  EdgeType,
  GraphEdge,
  GraphNode,
  GraphStore,
  NewEdge,
  NewNode,
  NodeQuery,
  NodeType,
  Origin,
  Props,
  TemporalQuery,
} from "./types";
import { GRAPH_EDGE_TYPE_CHECK, GRAPH_SCHEMA_STATEMENTS, graphEdgesTableSql } from "./schema";
import { isServable } from "./memory";

/** Minimal SQL surface the generic store needs. SQL uses `?` placeholders. */
export interface SqlExecutor {
  readonly dialect?: "sqlite" | "postgres";
  all<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]>;
  /** Execute a write; resolves to the number of rows changed. */
  run(sql: string, params: unknown[]): Promise<number>;
}

// ---------------------------------------------------------------------------------------------
// D1 adapter
// ---------------------------------------------------------------------------------------------

/** The slice of D1Database this package uses (structurally compatible with the real binding). */
export interface D1Like {
  prepare(sql: string): D1StatementLike;
}
export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

export function d1Executor(db: D1Like): SqlExecutor {
  return {
    dialect: "sqlite",
    async all<T>(sql: string, params: unknown[]): Promise<T[]> {
      const r = await db.prepare(sql).bind(...params).all<T>();
      return r.results ?? [];
    },
    async run(sql: string, params: unknown[]): Promise<number> {
      const r = await db.prepare(sql).bind(...params).run();
      return r.meta?.changes ?? 0;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Postgres adapter (no driver dependency: inject `query`)
// ---------------------------------------------------------------------------------------------

/** pg-compatible query function: `pool.query.bind(pool)` or an HTTP proxy. */
export type PgQuery = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;

/** Rewrite `?` placeholders to `$1..$n`. The schema and queries never contain a literal `?`. */
export function toPgPlaceholders(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

export function postgresExecutor(query: PgQuery): SqlExecutor {
  return {
    dialect: "postgres",
    async all<T>(sql: string, params: unknown[]): Promise<T[]> {
      return (await query(toPgPlaceholders(sql), params)).rows as T[];
    },
    async run(sql: string, params: unknown[]): Promise<number> {
      const r = await query(toPgPlaceholders(sql), params);
      return r.rowCount ?? 0;
    },
  };
}

export const createD1GraphStore = (db: D1Like): SqlGraphStore => new SqlGraphStore(d1Executor(db));
export const createPostgresGraphStore = (query: PgQuery): SqlGraphStore => new SqlGraphStore(postgresExecutor(query));

const isLegacyTypeCheck = (def: string): boolean =>
  /\btype\b/i.test(def) && /\bfixes\b/.test(def) && !def.includes("co_converged");

async function migrateSqliteEdges(db: SqlExecutor): Promise<void> {
  const rows = await db.all<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'graph_edges'",
    [],
  );
  const ddl = rows[0]?.sql ?? "";
  if (!ddl || !/\bCHECK\b/i.test(ddl) || ddl.includes("co_converged")) return;
  await db.run("DROP TABLE IF EXISTS graph_edges_new", []);
  await db.run(graphEdgesTableSql("graph_edges_new", false), []);
  await db.run(`INSERT INTO graph_edges_new (${EDGE_COLS}) SELECT ${EDGE_COLS} FROM graph_edges`, []);
  await db.run("DROP TABLE graph_edges", []);
  await db.run("ALTER TABLE graph_edges_new RENAME TO graph_edges", []);
  await db.run("CREATE INDEX IF NOT EXISTS graph_edges_src ON graph_edges (src, type)", []);
  await db.run("CREATE INDEX IF NOT EXISTS graph_edges_dst ON graph_edges (dst, type)", []);
}

async function migratePostgresEdges(db: SqlExecutor): Promise<void> {
  const rows = await db.all<{ conname: string; def: string }>(
    `SELECT c.conname AS conname, pg_get_constraintdef(c.oid) AS def
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE t.relname = 'graph_edges' AND n.nspname = current_schema() AND c.contype = 'c'`,
    [],
  );
  const legacy = rows.filter((r) => typeof r.def === "string" && isLegacyTypeCheck(r.def));
  if (legacy.length === 0) return;
  for (const r of legacy) {
    const quoted = `"${r.conname.replace(/"/g, '""')}"`;
    await db.run(`ALTER TABLE graph_edges DROP CONSTRAINT IF EXISTS ${quoted}`, []);
  }
  const hasCurrent = rows.some((r) => typeof r.def === "string" && r.def.includes("co_converged"));
  if (!hasCurrent) {
    await db.run(`ALTER TABLE graph_edges ADD CONSTRAINT graph_edges_type_check ${GRAPH_EDGE_TYPE_CHECK}`, []);
  }
}

/**
 * Run the shared schema (idempotent: CREATE ... IF NOT EXISTS) and auto-migrate legacy
 * `graph_edges` CHECK constraints lacking `'co_converged'` (R11).
 */
export async function ensureGraphSchema(db: SqlExecutor): Promise<void> {
  for (const stmt of GRAPH_SCHEMA_STATEMENTS) await db.run(stmt, []);
  if (db.dialect === "sqlite") {
    await migrateSqliteEdges(db);
    return;
  }
  if (db.dialect === "postgres") {
    try {
      await migratePostgresEdges(db);
    } catch (e) {
      // Tests run postgresExecutor over SQLite (sqlitePg), which has sqlite_master instead of pg_constraint.
      try {
        await migrateSqliteEdges(db);
      } catch {
        throw e;
      }
    }
    return;
  }
  try {
    await migrateSqliteEdges(db);
  } catch (e) {
    try {
      await migratePostgresEdges(db);
    } catch {
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Generic SQL store
// ---------------------------------------------------------------------------------------------

interface NodeRow {
  id: string;
  type: string;
  origin: string;
  props: string;
  t_valid: number | string;
  t_invalid: number | string | null;
  sandbox_verified: number | string | boolean;
}
interface EdgeRow {
  id: string;
  type: string;
  src: string;
  dst: string;
  props: string;
  t_valid: number | string;
  t_invalid: number | string | null;
}

const NODE_COLS = "id, type, origin, props, t_valid, t_invalid, sandbox_verified";
const EDGE_COLS = "id, type, src, dst, props, t_valid, t_invalid";

const num = (v: number | string): number => (typeof v === "number" ? v : Number(v));
const numOrNull = (v: number | string | null): number | null => (v === null || v === undefined ? null : num(v));

function toNode(r: NodeRow): GraphNode {
  return {
    id: r.id,
    type: r.type as NodeType,
    origin: r.origin as Origin,
    props: JSON.parse(r.props) as Props,
    t_valid: num(r.t_valid),
    t_invalid: numOrNull(r.t_invalid),
    sandbox_verified: r.sandbox_verified === true || Number(r.sandbox_verified) === 1,
  };
}
function toEdge(r: EdgeRow): GraphEdge {
  return {
    id: r.id,
    type: r.type as EdgeType,
    src: r.src,
    dst: r.dst,
    props: JSON.parse(r.props) as Props,
    t_valid: num(r.t_valid),
    t_invalid: numOrNull(r.t_invalid),
  };
}

function temporal(q: TemporalQuery | undefined): { sql: string; params: unknown[] } {
  if (q?.includeInvalid) return { sql: "", params: [] };
  if (q?.at !== undefined) return { sql: " AND t_valid <= ? AND (t_invalid IS NULL OR t_invalid > ?)", params: [q.at, q.at] };
  return { sql: " AND t_invalid IS NULL", params: [] };
}

export class SqlGraphStore implements GraphStore {
  constructor(private readonly db: SqlExecutor) {}

  /** Create tables if missing. */
  ensureSchema(): Promise<void> {
    return ensureGraphSchema(this.db);
  }

  async upsertNode(n: NewNode): Promise<GraphNode> {
    const changes = await this.db.run(
      `INSERT INTO graph_nodes (${NODE_COLS}) VALUES (?, ?, ?, ?, ?, NULL, 0) ON CONFLICT (id) DO NOTHING`,
      [n.id, n.type, n.origin, JSON.stringify(n.props ?? {}), n.t_valid],
    );
    const node = await this.getNode(n.id);
    if (!node) throw new Error(`node ${n.id} vanished after insert`);
    if (changes === 0) {
      if (node.type !== n.type) throw new Error(`node ${n.id} exists with type ${node.type}, not ${n.type}`);
      if (n.props && Object.keys(n.props).length) {
        await this.patchNodeProps(n.id, n.props);
        return (await this.getNode(n.id)) ?? node;
      }
    }
    return node;
  }

  async getNode(id: string): Promise<GraphNode | null> {
    const rows = await this.db.all<NodeRow>(`SELECT ${NODE_COLS} FROM graph_nodes WHERE id = ?`, [id]);
    return rows[0] ? toNode(rows[0]) : null;
  }

  async patchNodeProps(id: string, patch: Props): Promise<void> {
    const node = await this.getNode(id);
    if (!node) return;
    await this.db.run(`UPDATE graph_nodes SET props = ? WHERE id = ?`, [JSON.stringify({ ...node.props, ...patch }), id]);
  }

  async invalidateNode(id: string, at: number): Promise<boolean> {
    const changed = await this.db.run(`UPDATE graph_nodes SET t_invalid = ? WHERE id = ? AND t_invalid IS NULL`, [at, id]);
    await this.db.run(`UPDATE graph_edges SET t_invalid = ? WHERE (src = ? OR dst = ?) AND t_invalid IS NULL`, [at, id, id]);
    return changed > 0;
  }

  async markSandboxVerified(id: string): Promise<void> {
    await this.db.run(`UPDATE graph_nodes SET sandbox_verified = 1 WHERE id = ?`, [id]);
  }

  async addEdge(e: NewEdge): Promise<GraphEdge> {
    await this.db.run(
      `INSERT INTO graph_edges (${EDGE_COLS}) VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT (id) DO NOTHING`,
      [e.id, e.type, e.src, e.dst, JSON.stringify(e.props ?? {}), e.t_valid],
    );
    const rows = await this.db.all<EdgeRow>(`SELECT ${EDGE_COLS} FROM graph_edges WHERE id = ?`, [e.id]);
    if (!rows[0]) throw new Error(`edge ${e.id} vanished after insert`);
    return toEdge(rows[0]);
  }

  async invalidateEdge(id: string, at: number): Promise<boolean> {
    return (await this.db.run(`UPDATE graph_edges SET t_invalid = ? WHERE id = ? AND t_invalid IS NULL`, [at, id])) > 0;
  }

  private async edges(col: "src" | "dst", id: string, q?: EdgeQuery): Promise<GraphEdge[]> {
    const t = temporal(q);
    const params: unknown[] = [id];
    let sql = `SELECT ${EDGE_COLS} FROM graph_edges WHERE ${col} = ?`;
    if (q?.type) {
      sql += " AND type = ?";
      params.push(q.type);
    }
    sql += t.sql + " ORDER BY t_valid, id";
    params.push(...t.params);
    return (await this.db.all<EdgeRow>(sql, params)).map(toEdge);
  }
  edgesFrom(id: string, q?: EdgeQuery): Promise<GraphEdge[]> {
    return this.edges("src", id, q);
  }
  edgesTo(id: string, q?: EdgeQuery): Promise<GraphEdge[]> {
    return this.edges("dst", id, q);
  }

  async nodesByType(type: NodeType, q?: NodeQuery): Promise<GraphNode[]> {
    const t = temporal(q);
    const params: unknown[] = [type];
    let sql = `SELECT ${NODE_COLS} FROM graph_nodes WHERE type = ?`;
    if (q?.origin) {
      sql += " AND origin = ?";
      params.push(q.origin);
    }
    sql += t.sql + " ORDER BY id";
    params.push(...t.params);
    return (await this.db.all<NodeRow>(sql, params)).map(toNode);
  }

  async servedClaims(at?: number): Promise<GraphNode[]> {
    const all = await this.nodesByType("Claim", at === undefined ? undefined : { at });
    return all.filter(isServable);
  }

  async hasApplied(key: string): Promise<boolean> {
    return (await this.db.all(`SELECT key FROM graph_applied WHERE key = ?`, [key])).length > 0;
  }
  async markApplied(key: string, at: number): Promise<boolean> {
    return (await this.db.run(`INSERT INTO graph_applied (key, at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING`, [key, at])) > 0;
  }
  async getMeta(key: string): Promise<string | null> {
    const rows = await this.db.all<{ value: string }>(`SELECT value FROM graph_meta WHERE key = ?`, [key]);
    return rows[0]?.value ?? null;
  }
  async setMeta(key: string, value: string): Promise<void> {
    await this.db.run(
      `INSERT INTO graph_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }
}
