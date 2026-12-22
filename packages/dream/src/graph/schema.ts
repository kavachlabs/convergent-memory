/**
 * Shared SQL schema for the D1 (SQLite) and Postgres adapters. Portable subset: TEXT / BIGINT /
 * INTEGER columns, `?` placeholders (the Postgres adapter rewrites them to $n), ON CONFLICT upserts.
 * JSON lives in TEXT columns. Rows are invalidated (t_invalid), never deleted.
 *
 * Fix round 2 (N1) adds the edge type 'co_converged'. Review 3 (R11): ensureGraphSchema detects
 * legacy graph_edges CHECK constraints lacking 'co_converged' and migrates automatically.
 */

export const GRAPH_EDGE_TYPE_CHECK =
  "CHECK (type IN ('fixes','applies_to','observed_on','converged_by','supersedes','contradicts','derived_from','receipt_by','co_converged'))";

export function graphEdgesTableSql(tableName: string, ifNotExists = true): string {
  return `CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${tableName} (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL ${GRAPH_EDGE_TYPE_CHECK},
  src TEXT NOT NULL,
  dst TEXT NOT NULL,
  props TEXT NOT NULL DEFAULT '{}',
  t_valid BIGINT NOT NULL,
  t_invalid BIGINT
)`;
}

export const GRAPH_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS graph_nodes (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('Page','ErrorSignature','Symbol','PackageVersion','Claim','Principal')),
  origin TEXT NOT NULL CHECK (origin IN ('observed','converged','dreamed')),
  props TEXT NOT NULL DEFAULT '{}',
  t_valid BIGINT NOT NULL,
  t_invalid BIGINT,
  sandbox_verified INTEGER NOT NULL DEFAULT 0
)`,
  `CREATE INDEX IF NOT EXISTS graph_nodes_type ON graph_nodes (type, origin)`,
  graphEdgesTableSql("graph_edges"),
  `CREATE INDEX IF NOT EXISTS graph_edges_src ON graph_edges (src, type)`,
  `CREATE INDEX IF NOT EXISTS graph_edges_dst ON graph_edges (dst, type)`,
  `CREATE TABLE IF NOT EXISTS graph_applied (
  key TEXT PRIMARY KEY,
  at BIGINT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS graph_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`,
];

export const GRAPH_SCHEMA_SQL: string = GRAPH_SCHEMA_STATEMENTS.map((s) => s + ";").join("\n\n");
