/**
 * Room DO SQLite schema (section 4 plus the bookkeeping the spec leaves implicit).
 * Every statement is idempotent; `migrate` runs in the constructor under blockConcurrencyWhile.
 *
 * Additions beyond section 4:
 *  - staged: agent_key, source_ref (needed for log contributions / DigestEntry).
 *  - clusters: one row per online cluster (cluster_key, tier, sandbox flag, dirty flag, promoted claim).
 *  - promoted: evidence_json, source_ref, risk_tier, digest_version, updated_at (DigestEntry needs them).
 *  - receipts: agent_key, received_at.
 *  - sections: changed_at (set by retireBySection).
 *  - ops: opId dedupe for every mutating RPC (section 5), with the stored result.
 *  - pending: side effects of promotion/demotion/retirement not yet completed (log append, cache
 *    purge, event emit); retried from the alarm so a crash mid-way is safe.
 *  - seen: agent keys seen via receipts / websocket hello (rooms.status "agents seen this week").
 *    Staging never writes here, so status cannot reveal staging.
 *  - receipt_inbox: every receipts() batch is persisted here before the call returns (a 200 to the client
 *    means durable); the alarm aggregates and deletes. One row per batch, so the bucket write count scales
 *    with batches, not receipts.
 *  - ws_tickets: single-use WebSocket tickets (SHA-256 of the ticket), bound to this room and an org.
 *  - clusters.sandbox_checked_at: last tier-2 sandbox probe request (rate-limits probes).
 *  - clusters.probe_range / sandbox_range: the version_range last sent to the sandbox, and the one a pass was
 *    recorded for. A pass only holds while the representative range still equals sandbox_range (H3).
 *  - claim_bytes: PRIVATE. The exact signed bytes (utf8 canonicalClaimJson) of every staged claim and their hex
 *    SHA-256 (Contribution.claim_hash), so an auditor handed the bytes can check the logged signature (M5). Never
 *    read by digest/status/metrics; contains error_norm, so it is never published. Expires with its staged row.
 *  - receipt_outbox: verified receipt batches waiting to be forwarded to the dream worker (H5), written in the same
 *    transaction as the receipts, drained by the pending runner with backoff, deleted only after a successful send.
 *
 * Version 3 (fix round 1) adds claim_bytes, receipt_outbox and the two cluster columns.
 * Version 4 (fix round 1, L7) adds staged.token_iat (iat of the agent token that staged the claim; promotion drops
 * members whose agent was revoked or whose token predates an org-level cut-off or key rotation) and
 * ws_tickets.token_iat / token_exp (sockets are closed when their token expires or is revoked). Rows staged before
 * version 4 have token_iat NULL, which is treated as 0 (oldest possible): any org-level cut-off or rotation drops them.
 * Version 6 (fix round 2, N1 / N7; version 5 added clusters.closed_at) adds:
 *  - receipts.token_iat: iat of the agent token a receipt was submitted with; aggregation drops receipts whose agent is
 *    no longer valid (agentStatus), so a revoked agent's receipts stop counting (NULL = 0, as for staged rows).
 *  - promotion_candidates: PRIVATE. Per promoted claim, the live but uncounted orgs that staged a successful claim in
 *    the cluster before promotion (earliest claim each, at most MAX_PROMOTION_CANDIDATES, lottery-ticket orgs
 *    excluded). Written in the promote transaction; never read by digest/status/metrics; forwarded to the dream worker
 *    only (receipt_outbox, batch ids "cb_").
 *  - candidate_commitments: PRIVATE. The salt and commitment logged as PromotionRecord.candidates_commitment.
 * Version 7 (review 3, R1) adds:
 *  - promoted_keys: every clusterKey ever promoted in the room, with the time it was FIRST promoted. Kept for good (a
 *    demoted or retired claim's fix stays public in the log). An org is never a promotion candidate for a key it
 *    staged at or after that time: the fix was already public, so staging it proves nothing. Backfilled from
 *    promoted JOIN clusters on migration. Never read by digest/status/metrics.
 * Version 8 (review 3, R5 / R11):
 *  - receipts deduplicated to latest per (claim_id, principal, env_hash) via unique index + upsert.
 *  - dead_letter_outbox stores outbox batches permanently rejected (400/422) or exceeding retry cap.
 * Version 9 (multi-error_sig fix-centric convergence):
 *  - promoted_error_sigs stores the sorted deduplicated error_sig aliases observed across counted members of each
 *    promoted cluster (legacy pre-v9 rows have no entry here so their v1 Merkle proofs verify unchanged).
 */

export const SCHEMA_VERSION = 9;

const STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS staged (
     claim_id TEXT PRIMARY KEY, error_sig TEXT NOT NULL, section_hash TEXT NOT NULL,
     version_range TEXT NOT NULL, kind TEXT NOT NULL, fix_json TEXT NOT NULL, evidence_json TEXT NOT NULL,
     source_ref TEXT, principal TEXT NOT NULL, model_vendor TEXT NOT NULL, harness TEXT NOT NULL,
     agent_key TEXT NOT NULL, cluster_id TEXT NOT NULL, created_at INTEGER NOT NULL, sig TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS staged_cluster ON staged(cluster_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS staged_created ON staged(created_at)`,
  `CREATE TABLE IF NOT EXISTS clusters (
     cluster_id TEXT PRIMARY KEY, cluster_key TEXT NOT NULL, kind TEXT NOT NULL, risk_tier INTEGER NOT NULL,
     sandbox_passed INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 1,
     promoted_claim_id TEXT, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS clusters_key ON clusters(cluster_key, created_at)`,
  `CREATE INDEX IF NOT EXISTS clusters_dirty ON clusters(dirty)`,
  `CREATE TABLE IF NOT EXISTS promoted (
     claim_id TEXT PRIMARY KEY, cluster_id TEXT NOT NULL UNIQUE, error_sig TEXT NOT NULL,
     section_hash TEXT NOT NULL, version_range TEXT NOT NULL, kind TEXT NOT NULL, fix_json TEXT NOT NULL,
     evidence_json TEXT NOT NULL, source_ref TEXT, risk_tier INTEGER NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('active','contested','stale_reverify','retired')),
     principals INTEGER NOT NULL, vendors INTEGER NOT NULL, promoted_at INTEGER NOT NULL,
     log_index INTEGER, digest_version INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS promoted_section ON promoted(section_hash)`,
  `CREATE INDEX IF NOT EXISTS promoted_state ON promoted(state)`,
  `CREATE TABLE IF NOT EXISTS receipts (
     claim_id TEXT NOT NULL, principal TEXT NOT NULL, agent_key TEXT NOT NULL, resolved INTEGER NOT NULL,
     version TEXT NOT NULL, env_hash TEXT NOT NULL, weight REAL NOT NULL, at INTEGER NOT NULL,
     received_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS receipts_claim ON receipts(claim_id)`,
  `CREATE TABLE IF NOT EXISTS sections (
     section_hash TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, changed_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ops (op_id TEXT PRIMARY KEY, kind TEXT NOT NULL, result TEXT, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ops_at ON ops(at)`,
  `CREATE TABLE IF NOT EXISTS pending (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, claim_id TEXT NOT NULL,
     digest_version INTEGER NOT NULL, event_json TEXT NOT NULL, log_op_id TEXT NOT NULL, log_index INTEGER,
     purged INTEGER NOT NULL DEFAULT 0, emitted INTEGER NOT NULL DEFAULT 0,
     attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS seen (agent_key TEXT PRIMARY KEY, last_seen INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS seen_last ON seen(last_seen)`,
  `CREATE TABLE IF NOT EXISTS receipt_inbox (op_id TEXT PRIMARY KEY, batch_json TEXT NOT NULL, received_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS claim_bytes (claim_id TEXT PRIMARY KEY, bytes TEXT NOT NULL, claim_hash TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS receipt_outbox (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL UNIQUE, batch_json TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS dead_letter_outbox (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, batch_json TEXT NOT NULL,
     status INTEGER NOT NULL, attempts INTEGER NOT NULL, dead_lettered_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ws_tickets (
     ticket_hash TEXT PRIMARY KEY, org TEXT NOT NULL, harness TEXT NOT NULL, vendor TEXT NOT NULL,
     agent_key TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS promotion_candidates (
     claim_id TEXT NOT NULL, org TEXT NOT NULL, staged_claim_id TEXT NOT NULL, claim_hash TEXT NOT NULL,
     created_at INTEGER NOT NULL, PRIMARY KEY (claim_id, org))`,
  `CREATE TABLE IF NOT EXISTS candidate_commitments (claim_id TEXT PRIMARY KEY, salt TEXT NOT NULL, commitment TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS promoted_keys (cluster_key TEXT PRIMARY KEY, first_promoted_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS promoted_error_sigs (claim_id TEXT PRIMARY KEY, error_sigs_json TEXT NOT NULL)`,
];

function hasColumn(sql: SqlStorage, table: string, col: string): boolean {
  return sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((r) => r.name === col);
}

function storedVersion(sql: SqlStorage): number | null {
  const hasMeta = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).one().n > 0;
  if (!hasMeta) return null;
  const row = sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = 'schema_version'`).toArray()[0];
  return row ? Number(row.v) : null;
}

/**
 * Read-only: "fresh" when this DO has never been migrated (no meta table / no stored version: nothing to read),
 * "current" when the stored version matches, "stale" when an older schema exists and must be migrated.
 */
export function schemaState(sql: SqlStorage): "fresh" | "current" | "stale" {
  const v = storedVersion(sql);
  return v === null ? "fresh" : v === SCHEMA_VERSION ? "current" : "stale";
}

/**
 * Bring the schema to SCHEMA_VERSION. Runs in the constructor (every wake), so it is read-only when the stored version
 * already matches (M4: an unauthenticated read that wakes a room must not cost a storage write). Returns true when it
 * migrated (wrote).
 */
export function migrate(sql: SqlStorage): boolean {
  if (storedVersion(sql) === SCHEMA_VERSION) return false;
  for (const s of STATEMENTS) sql.exec(s);
  const cols: Array<[string, string]> = [
    ["sandbox_checked_at", "INTEGER"],
    ["probe_range", "TEXT"],
    ["sandbox_range", "TEXT"],
    ["closed_at", "INTEGER"],
  ];
  for (const [c, t] of cols) if (!hasColumn(sql, "clusters", c)) sql.exec(`ALTER TABLE clusters ADD COLUMN ${c} ${t}`);
  const added: Array<[string, string, string]> = [
    ["staged", "token_iat", "INTEGER"],
    ["ws_tickets", "token_iat", "INTEGER"],
    ["ws_tickets", "token_exp", "INTEGER"],
    ["receipts", "token_iat", "INTEGER"],
  ];
  for (const [tb, c, t] of added) if (!hasColumn(sql, tb, c)) sql.exec(`ALTER TABLE ${tb} ADD COLUMN ${c} ${t}`);
  // R5 (v8): deduplicate existing receipts to latest per (claim_id, principal, env_hash), then enforce unique index.
  sql.exec(
    `DELETE FROM receipts WHERE EXISTS (
       SELECT 1 FROM receipts r2
       WHERE r2.claim_id = receipts.claim_id
         AND r2.principal = receipts.principal
         AND r2.env_hash = receipts.env_hash
         AND (r2.at > receipts.at OR (r2.at = receipts.at AND r2.rowid > receipts.rowid))
     )`,
  );
  sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS receipts_uniq ON receipts(claim_id, principal, env_hash)`);
  // R1: every key promoted before version 7 (promoted clusters are never pruned), with its earliest promotion.
  sql.exec(
    `INSERT INTO promoted_keys (cluster_key, first_promoted_at)
     SELECT c.cluster_key, MIN(p.promoted_at) FROM promoted p JOIN clusters c ON c.cluster_id = p.cluster_id
     WHERE true GROUP BY c.cluster_key
     ON CONFLICT(cluster_key) DO UPDATE SET first_promoted_at = MIN(first_promoted_at, excluded.first_promoted_at)`,
  );
  sql.exec(`INSERT INTO meta (k, v) VALUES ('schema_version', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, String(SCHEMA_VERSION));
  return true;
}
