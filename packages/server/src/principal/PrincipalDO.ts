/**
 * Principal Durable Object (spec sections 4, 5, 7). One per organisation, addressed by
 * idFromName(principalName(orgId)); the DO learns its org id from ctx.id.name ("principal:<org>").
 *
 * Org-held keys: the organisation generates and keeps its own Ed25519 key and mints agent tokens locally
 * (`cm-org` in @cm/mcp-local). This DO stores ONLY the org's public key, bound by DNS TXT / GitHub
 * verification whose challenge value commits to that key (orgKeyChallengeValue). It never sees a private key.
 *
 * Holds: identity (public key + token cut-off), the agent revocation list, reputation (written nightly by
 * the dream worker, or by an audited override that is also appended to the transparency log) and its public
 * audit trail, per-day quotas, keys retired by rotation, seen org-request nonces, and an `ops` table that dedupes
 * every mutating RPC by (method, opId). Results stored in `ops` never contain secrets.
 *
 * Verification is stateless (N2; L4 griefing): the challenge for (org, pubkey) is derived from
 * VERIFY_CHALLENGE_SECRET and the current epoch (verification.ts challengeFor), so a start stores nothing and
 * nobody can fill a table or hit a cap to block another key's onboarding or rotation. Completion names the key;
 * the server recomputes that key's values for the current and previous epoch and binds the key iff one is
 * published. A value binds only the key it was derived for, so publishing records never helps anyone else.
 * A key that was replaced by a rotation can never be re-bound (retired_keys): its old record may still be
 * published, and whoever stole it must not be able to undo the rotation.
 *
 * Key rotation: a fresh verification with a new key replaces the bound key at once. Tokens signed by the old
 * key stop verifying immediately (verifyAgent checks against the bound key only); they do not live on until
 * expiry. Tokens signed by the new key but issued before the rotation (iat < rotated_at) are refused too, by
 * verifyAgent and agentStatus alike (N4). Org-level revocation without rotating: revokeAllTokens / an org-signed
 * ORG_REVOKE_ALL request sets `tokens_not_before`, and tokens with iat earlier than it are rejected.
 *
 * Mutating methods are written so that the dedupe check and the write happen without an await in
 * between, or (where an await is unavoidable: hashing, signature checks, the verification fetch) re-check
 * state after the await, so concurrent retries of one opId converge on one stored result.
 */

import { DurableObject } from "cloudflare:workers";
import {
  CLOCK_SKEW_MS,
  DEFAULT_QUOTA,
  ED25519_PUBKEY_RE,
  isPublicKey,
  logShardFor,
  logShardName,
  ORG_ID_RE,
  ORG_NONCE_RE,
  ORG_REQUEST_MAX_SKEW_MS,
  ORG_REVOKE_ALL,
  type OrgRevocation,
  overrideLogOpId,
  type PrincipalRPC,
  peekAgentToken,
  type Reputation,
  type ReputationOverrideRecord,
  singletonCluster,
  TOKEN_TTL_MS,
  TRUST_CLUSTER_RE,
  type VerificationChallenge,
  type VerificationMethod,
  type VerifiedAgent,
  ulid,
  verifyAgentToken,
  verifyOrgRevocationSignature,
} from "@cm/shared";
import type { Env } from "../env";
import {
  challengeEpoch,
  challengeExpiresAt,
  challengeFor,
  DEFAULT_DOH_RESOLVER_URL,
  DEFAULT_GITHUB_API_URL,
  DNS_CHALLENGE_PREFIX,
  dnsTxtValues,
  githubOrgTexts,
  type VerifierConfig,
  VERIFY_SECRET_MIN_LENGTH,
} from "./verification";

/** ops rows older than this are pruned; callers must not retry an opId after it. */
export const OP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** quota rows older than this many days are pruned. */
const QUOTA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Seen org-request nonces are kept this long (twice the accepted skew on either side). */
const NONCE_RETENTION_MS = 4 * ORG_REQUEST_MAX_SKEW_MS;
/** socket_rooms entries are kept this long (a socket is closed when its token expires). */
const SOCKET_ROOM_RETENTION_MS = TOKEN_TTL_MS + CLOCK_SKEW_MS;
/** At most this many rooms are remembered per org for socket re-checks. */
export const MAX_SOCKET_ROOMS = 1024;
/** Reputation history served publicly (newest first). */
export const REPUTATION_HISTORY_LIMIT = 100;

export type QuotaKind = "stage" | "receipt";
/**
 * `nightly` = the dream worker's computation; `admin` = operator override (gateway/admin.ts); `rpc` = a write over the
 * internal RoomsService route that does not claim to be the nightly run. admin and rpc writes are overrides: each is
 * appended to the transparency log (ReputationOverrideRecord) before it is applied.
 */
export type ReputationSource = "nightly" | "admin" | "rpc";

export type AttestedVerificationMethod = "github_oidc" | "github_token";
export type PrincipalVerificationMethod = VerificationMethod | AttestedVerificationMethod;

export interface PrincipalInfo {
  org_id: string;
  verified: boolean;
  verified_by: PrincipalVerificationMethod | null;
  verified_at: number | null;
  /** base64url Ed25519 public key of the org (verifies agent tokens and org-signed requests). */
  pubkey: string | null;
  /** Tokens with iat before this (ms) are rejected (org-level revocation); null if never set. */
  tokens_not_before: number | null;
  /** When the current key replaced an earlier one (ms); tokens issued before it are invalid. Null if never rotated. */
  rotated_at: number | null;
}

export interface ReputationHistoryEntry {
  at: number;
  score: number;
  cluster: string;
  prev_score: number | null;
  prev_cluster: string | null;
  source: ReputationSource;
  /** Transparency-log index of the ReputationOverrideRecord (admin / rpc writes); null for nightly writes. */
  log_index: number | null;
}

export type OrgRevocationResult = "revoked" | "unverified" | "bad_signature" | "stale" | "replay" | "bad_request";

export const PRINCIPAL_SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS identity (
  org_id TEXT PRIMARY KEY, verified_by TEXT, verified_at INTEGER, pubkey TEXT, tokens_not_before INTEGER, rotated_at INTEGER);
CREATE TABLE IF NOT EXISTS agents (
  agent_key TEXT PRIMARY KEY, harness TEXT, vendor TEXT, created_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS reputation (
  id INTEGER PRIMARY KEY CHECK (id = 1), score REAL, trust_cluster TEXT, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS reputation_audit (
  seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, score REAL NOT NULL, trust_cluster TEXT NOT NULL,
  prev_score REAL, prev_cluster TEXT, source TEXT NOT NULL, log_index INTEGER);
CREATE TABLE IF NOT EXISTS quota (
  day TEXT PRIMARY KEY, staged_writes INTEGER NOT NULL DEFAULT 0, receipts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS retired_keys (pubkey TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS socket_rooms (room TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS org_nonces (nonce TEXT PRIMARY KEY, sig TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ops (
  method TEXT NOT NULL, op_id TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (method, op_id));
CREATE INDEX IF NOT EXISTS ops_at ON ops (at);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

type IdentityRow = {
  verified_by: string | null;
  verified_at: number | null;
  pubkey: string | null;
  tokens_not_before: number | null;
  rotated_at: number | null;
};

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export class PrincipalDO extends DurableObject<Env> implements PrincipalRPC {
  private readonly storageSql: SqlStorage;
  /** R8: true while this DO has no schema at all (read methods return empty/unverified without DDL). */
  private fresh = false;
  /** R12: serialize setReputation so pre-await prev readings and opId dedupe cannot race. */
  private repQueue: Promise<boolean> = Promise.resolve(true);
  /** Verification network access. Tests replace `verifier.fetcher` via runInDurableObject. */
  verifier: VerifierConfig;
  /** Clock; replaceable in tests. */
  now: () => number = () => Date.now();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.storageSql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => {
      const st = this.schemaState();
      if (st === "fresh") this.fresh = true;
      else if (st === "stale") this.migrate();
    });
    this.verifier = {
      fetcher: (input, init) => fetch(input, init),
      dohResolverUrl: env.DOH_RESOLVER_URL || DEFAULT_DOH_RESOLVER_URL,
      githubApiUrl: env.GITHUB_API_URL || DEFAULT_GITHUB_API_URL,
    };
  }

  private schemaState(): "fresh" | "current" | "stale" {
    const hasMeta =
      this.storageSql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'").one().n > 0;
    if (hasMeta) {
      const row = this.storageSql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'schema_version'").toArray()[0];
      return row && Number(row.v) === PRINCIPAL_SCHEMA_VERSION ? "current" : "stale";
    }
    const hasIdentity =
      this.storageSql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'identity'").one().n > 0;
    return hasIdentity ? "stale" : "fresh";
  }

  private ensureSchema(): void {
    if (!this.fresh) return;
    this.migrate();
    this.fresh = false;
  }

  private get sql(): SqlStorage {
    this.ensureSchema();
    return this.storageSql;
  }

  /**
   * Idempotent schema setup. Writes nothing on an up-to-date schema (reads table_info only).
   * Legacy DOs (server-held keys): the stored private key is erased and the server-generated public key is
   * UNBOUND as well, because an insider who copied the old private key could otherwise keep minting. Tokens
   * signed by it stop verifying; the org re-verifies with its own key (`cm-org keygen` + verify). Reputation
   * and revocations are kept. The old single-row `challenge` table (values that commit to no key) and the
   * pending-challenge table of fix round 1 (`challenges`; challenges are stateless now, N2) are dropped.
   */
  private migrate(): void {
    this.storageSql.exec(SCHEMA);
    const cols = this.storageSql.exec<{ name: string }>("PRAGMA table_info(identity)").toArray().map((r) => r.name);
    if (cols.includes("privkey")) {
      this.ctx.storage.transactionSync(() => {
        this.storageSql.exec("UPDATE identity SET pubkey = NULL WHERE privkey IS NOT NULL");
        this.storageSql.exec("UPDATE identity SET privkey = NULL");
      });
      try {
        this.storageSql.exec("ALTER TABLE identity DROP COLUMN privkey");
      } catch {
        // The column is already all-NULL; dropping it is cosmetic.
      }
    }
    if (!cols.includes("tokens_not_before")) this.storageSql.exec("ALTER TABLE identity ADD COLUMN tokens_not_before INTEGER");
    if (!cols.includes("rotated_at")) this.storageSql.exec("ALTER TABLE identity ADD COLUMN rotated_at INTEGER");
    const auCols = this.storageSql.exec<{ name: string }>("PRAGMA table_info(reputation_audit)").toArray().map((r) => r.name);
    if (!auCols.includes("log_index")) this.storageSql.exec("ALTER TABLE reputation_audit ADD COLUMN log_index INTEGER");
    const legacy = this.storageSql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('challenge', 'challenges')")
      .toArray();
    for (const t of legacy) this.storageSql.exec(`DROP TABLE ${t.name === "challenge" ? "challenge" : "challenges"}`);
    this.storageSql.exec(
      "INSERT INTO meta (k, v) VALUES ('schema_version', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      String(PRINCIPAL_SCHEMA_VERSION),
    );
    this.fresh = false;
  }

  /** Org id from the DO name. Throws if the DO was not addressed by idFromName(principalName(org)). */
  get orgId(): string {
    const name = this.ctx.id.name;
    if (!name || !name.startsWith("principal:")) throw new Error("PrincipalDO: not addressed by principalName(org)");
    const org = name.slice("principal:".length);
    if (!ORG_ID_RE.test(org)) throw new Error("PrincipalDO: bad org id");
    return org;
  }

  // -------------------------------------------------------------------------------------------
  // op dedupe
  // -------------------------------------------------------------------------------------------

  private opGet<T>(method: string, opId: string): T | undefined {
    const row = this.sql
      .exec<{ result: string }>("SELECT result FROM ops WHERE method = ? AND op_id = ?", method, opId)
      .toArray()[0];
    return row ? (JSON.parse(row.result) as T) : undefined;
  }

  /** Store a result unless one exists; return whichever is stored. Never store secrets here. */
  private opPut<T>(method: string, opId: string, result: T): T {
    const now = this.now();
    this.sql.exec("DELETE FROM ops WHERE at < ?", now - OP_RETENTION_MS);
    this.sql.exec(
      "INSERT OR IGNORE INTO ops (method, op_id, result, at) VALUES (?, ?, ?, ?)",
      method,
      opId,
      JSON.stringify(result),
      now,
    );
    return this.opGet<T>(method, opId) as T;
  }

  private identityRow(): IdentityRow | undefined {
    return this.sql
      .exec<IdentityRow>(
        "SELECT verified_by, verified_at, pubkey, tokens_not_before, rotated_at FROM identity WHERE org_id = ?",
        this.orgId,
      )
      .toArray()[0];
  }

  private agentRevoked(agentKey: string): boolean {
    const row = this.sql.exec<{ revoked: number }>("SELECT revoked FROM agents WHERE agent_key = ?", agentKey).toArray()[0];
    return row !== undefined && row.revoked !== 0;
  }

  private keyRetired(pubkey: string): boolean {
    return this.sql.exec("SELECT 1 FROM retired_keys WHERE pubkey = ?", pubkey).toArray().length > 0;
  }

  /** VERIFY_CHALLENGE_SECRET; throws Error("verify_unavailable") when unset or too short (fail closed). */
  challengeSecret(): string {
    const s = this.env.VERIFY_CHALLENGE_SECRET;
    if (typeof s !== "string" || s.length < VERIFY_SECRET_MIN_LENGTH) throw new Error("verify_unavailable");
    return s;
  }

  /** Throws Error("method_mismatch") unless dns: <-> dns_txt, gh: <-> github_org. */
  private checkMethod(method: VerificationMethod): void {
    const isDns = this.orgId.startsWith("dns:");
    if (!((method === "dns_txt" && isDns) || (method === "github_org" && !isDns))) throw new Error("method_mismatch");
  }

  // -------------------------------------------------------------------------------------------
  // PrincipalRPC
  // -------------------------------------------------------------------------------------------

  /**
   * Signature by the bound org key, iat/exp with skew, org = this DO's org, iat not before the org-level
   * cut-off nor before the current key was bound by a rotation (N4: the same rule as agentStatus, so a token that
   * would be dropped at promotion is refused at the gateway instead), agent key not revoked. Agent keys are not registered here (orgs mint locally), so any key the
   * org signed for is accepted unless revoked.
   */
  async verifyAgent(token: string): Promise<VerifiedAgent | null> {
    if (this.fresh) return null;
    const peek = peekAgentToken(token);
    if (!peek.ok || peek.value.payload.org !== this.orgId) return null;
    const id = this.identityRow();
    if (!id?.pubkey) return null;
    const payload = await verifyAgentToken(token, id.pubkey, this.now());
    if (!payload) return null;
    // Re-read after the await: a rotation or org-level revocation may have landed.
    const again = this.identityRow();
    if (!again || again.pubkey !== id.pubkey) return null;
    if (again.tokens_not_before !== null && payload.iat < again.tokens_not_before) return null;
    if (again.rotated_at !== null && payload.iat < again.rotated_at) return null;
    if (this.agentRevoked(payload.agent_key)) return null;
    return { org: payload.org, harness: payload.harness, vendor: payload.vendor };
  }

  async reputation(): Promise<Reputation> {
    if (this.fresh) return { score: 0, cluster: singletonCluster(this.orgId) };
    const row = this.sql
      .exec<{ score: number; trust_cluster: string }>("SELECT score, trust_cluster FROM reputation WHERE id = 1")
      .toArray()[0];
    return row ? { score: row.score, cluster: row.trust_cluster } : { score: 0, cluster: singletonCluster(this.orgId) };
  }

  /** Charge n units of today's (UTC) quota against DEFAULT_QUOTA. All-or-nothing; idempotent per opId. */
  async chargeQuota(kind: QuotaKind, n: number, opId?: string): Promise<boolean> {
    this.ensureSchema();
    if (opId !== undefined) {
      const prior = this.opGet<boolean>("chargeQuota", opId);
      if (prior !== undefined) return prior;
    }
    let ok: boolean;
    if ((kind !== "stage" && kind !== "receipt") || !Number.isSafeInteger(n) || n < 0) ok = false;
    else {
      const now = this.now();
      const day = utcDay(now);
      const col = kind === "stage" ? "staged_writes" : "receipts";
      const used =
        this.sql.exec<{ used: number }>(`SELECT ${col} AS used FROM quota WHERE day = ?`, day).toArray()[0]?.used ?? 0;
      ok = used + n <= DEFAULT_QUOTA[kind];
      if (ok && n > 0) {
        this.sql.exec(
          `INSERT INTO quota (day, ${col}) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET ${col} = ${col} + excluded.${col}`,
          day,
          n,
        );
        this.sql.exec("DELETE FROM quota WHERE day < ?", utcDay(now - QUOTA_RETENTION_MS));
      }
    }
    return opId !== undefined ? this.opPut("chargeQuota", opId, ok) : ok;
  }

  /**
   * Begin verification binding `orgPubkey`: returns the challenge for this key in the current epoch. Stateless (N2):
   * nothing is stored, so any number of starts for any keys never affects another key's challenge. The same key in
   * the same epoch always gets the same challenge. Throws Error("method_mismatch") if method does not fit the org id
   * (dns: <-> dns_txt, gh: <-> github_org), Error("bad_pubkey") for a malformed key, Error("verify_unavailable")
   * without VERIFY_CHALLENGE_SECRET. `opId` is accepted for interface compatibility and unused (no state to dedupe).
   */
  async startVerification(method: VerificationMethod, orgPubkey: string, _opId?: string): Promise<VerificationChallenge> {
    this.checkMethod(method);
    if (!isPublicKey(orgPubkey)) throw new Error("bad_pubkey");
    const secret = this.challengeSecret();
    const org = this.orgId;
    const epoch = challengeEpoch(this.now());
    const { nonce, value } = await challengeFor(secret, org, orgPubkey, epoch);
    return {
      org_id: org,
      method,
      record_value: value,
      expires_at: challengeExpiresAt(epoch),
      ...(method === "dns_txt" ? { record_name: DNS_CHALLENGE_PREFIX + org.slice(4) } : {}),
      nonce,
    };
  }

  private currentBinding(): { verified: boolean; pubkey: string | null } {
    if (this.fresh) return { verified: false, pubkey: null };
    const id = this.identityRow();
    return { verified: !!id?.pubkey, pubkey: id?.pubkey ?? null };
  }

  private bindingUnchanged(orgPubkey: string): boolean {
    return !this.fresh && (this.identityRow()?.pubkey === orgPubkey || this.keyRetired(orgPubkey));
  }

  private async commitVerifiedKey(
    orgPubkey: string,
    verifiedBy: PrincipalVerificationMethod,
    opMethod: string,
    opId: string,
  ): Promise<{ verified: boolean; pubkey: string | null }> {
    type Out = { verified: boolean; pubkey: string | null };
    const org = this.orgId;
    this.ensureSchema();
    const now = this.now();
    const out = this.ctx.storage.transactionSync((): { out: Out; rotated: boolean } => {
      const again = this.opGet<Out>(opMethod, opId);
      if (again) return { out: again, rotated: false };
      if (this.bindingUnchanged(orgPubkey)) return { out: this.currentBinding(), rotated: false };
      const before = this.identityRow();
      // A rotation: a key was bound before (or was unbound by the legacy migration) and a different one is bound now.
      const rotated = !!before && before.verified_at !== null;
      if (before?.pubkey) this.sql.exec("INSERT OR IGNORE INTO retired_keys (pubkey, at) VALUES (?, ?)", before.pubkey, now);
      // rotated_at (L7, N4): tokens issued before it are refused by verifyAgent and agentStatus.
      this.sql.exec(
        `INSERT INTO identity (org_id, verified_by, verified_at, pubkey) VALUES (?, ?, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET verified_by = excluded.verified_by, verified_at = excluded.verified_at,
           pubkey = excluded.pubkey,
           rotated_at = CASE WHEN identity.verified_at IS NOT NULL AND (identity.pubkey IS NULL OR identity.pubkey <> excluded.pubkey)
             THEN excluded.verified_at ELSE identity.rotated_at END`,
        org,
        verifiedBy,
        now,
        orgPubkey,
      );
      // New principals start at zero weight in their own trust cluster.
      this.sql.exec(
        "INSERT OR IGNORE INTO reputation (id, score, trust_cluster, updated_at) VALUES (1, 0, ?, ?)",
        singletonCluster(org),
        now,
      );
      return { out: this.opPut<Out>(opMethod, opId, { verified: true, pubkey: orgPubkey }), rotated };
    });
    if (out.rotated) await this.recheckRoomSockets();
    return out.out;
  }

  /**
   * Complete verification for `orgPubkey` with ONE lookup (DNS TXT set / GitHub profile): the key's challenge values
   * for the current and the previous epoch are recomputed, and the key is bound (first verification or rotation) iff
   * one of them is published. A zero-score reputation row is created if missing. Without a match, or for the key
   * that is already bound, or for a key retired by an earlier rotation, the current state is returned unchanged
   * ({verified, pubkey} of the bound key, if any). Only a binding result is stored under opId. Throws
   * Error("bad_pubkey") for a malformed key and Error("verify_unavailable") without VERIFY_CHALLENGE_SECRET.
   */
  async completeVerification(orgPubkey: string, opId: string): Promise<{ verified: boolean; pubkey: string | null }> {
    type Out = { verified: boolean; pubkey: string | null };
    if (!this.fresh) {
      const prior = this.opGet<Out>("completeVerification", opId);
      if (prior) return prior;
    }
    if (!isPublicKey(orgPubkey)) throw new Error("bad_pubkey");
    const secret = this.challengeSecret();
    if (this.bindingUnchanged(orgPubkey)) return this.currentBinding();

    const org = this.orgId;
    const isDns = org.startsWith("dns:");
    const epoch = challengeEpoch(this.now());
    const values = await Promise.all([epoch, epoch - 1].map(async (e) => (await challengeFor(secret, org, orgPubkey, e)).value));
    const published = isDns
      ? await dnsTxtValues(this.verifier, DNS_CHALLENGE_PREFIX + org.slice(4))
      : await githubOrgTexts(this.verifier, org.slice(3));
    const matched = values.some((v) => (isDns ? published.includes(v) : published.some((t) => t.includes(v))));
    if (!matched) return this.currentBinding();

    return this.commitVerifiedKey(orgPubkey, isDns ? "dns_txt" : "github_org", "completeVerification", opId);
  }

  /**
   * [ext] Bind `orgPubkey` on a `gh:<owner>` Principal DO after the gateway verified a GitHub Actions OIDC JWT
   * (`github_oidc`) or active GitHub org membership token (`github_token`). Preserves org-held keys (the DO never
   * holds a private key or bearer credential), key-rotation cut-offs (`rotated_at`), and `retired_keys` protection.
   */
  async bindVerifiedKey(
    orgPubkey: string,
    method: AttestedVerificationMethod,
    opId: string,
  ): Promise<{ verified: boolean; pubkey: string | null }> {
    type Out = { verified: boolean; pubkey: string | null };
    if (this.orgId.startsWith("dns:") || (method !== "github_oidc" && method !== "github_token")) {
      throw new Error("method_mismatch");
    }
    if (!isPublicKey(orgPubkey)) throw new Error("bad_pubkey");
    if (!this.fresh) {
      const prior = this.opGet<Out>("bindVerifiedKey", opId);
      if (prior) return prior;
    }
    if (this.bindingUnchanged(orgPubkey)) return this.currentBinding();
    return this.commitVerifiedKey(orgPubkey, method, "bindVerifiedKey", opId);
  }

  /** Revoke an agent key (also blacklists keys never seen here). True once revoked; false on a malformed key. */
  async revokeAgent(agentKey: string, opId: string): Promise<boolean> {
    if (typeof agentKey !== "string" || !ED25519_PUBKEY_RE.test(agentKey)) return false;
    this.ensureSchema();
    const prior = this.opGet<boolean>("revokeAgent", opId);
    if (prior !== undefined) return prior;
    this.markRevoked(agentKey);
    const out = this.opPut("revokeAgent", opId, true);
    await this.recheckRoomSockets();
    return out;
  }

  /**
   * [ext] Validity of a token for `agentKey` issued at `iat` (see PrincipalRPC.agentStatus). Read-only. A rotation
   * invalidates every token issued before the new key was bound, so mint new tokens AFTER verification completes.
   */
  async agentStatus(agentKey: string, iat: number): Promise<{ valid: boolean }> {
    if (this.fresh) return { valid: false };
    if (typeof agentKey !== "string" || !ED25519_PUBKEY_RE.test(agentKey) || typeof iat !== "number" || !Number.isFinite(iat))
      return { valid: false };
    const id = this.identityRow();
    if (!id?.pubkey) return { valid: false };
    if (this.agentRevoked(agentKey)) return { valid: false };
    if (id.tokens_not_before !== null && iat < id.tokens_not_before) return { valid: false };
    if (id.rotated_at !== null && iat < id.rotated_at) return { valid: false };
    return { valid: true };
  }

  /**
   * [ext] A Room DO accepted a socket for one of this org's agents: remember the room so a later revocation or
   * rotation can close the socket at once (recheckRoomSockets). Entries expire after a token lifetime plus skew (a
   * socket never outlives its token: the room closes it at expiry).
   */
  async noteSocketRoom(room: string): Promise<void> {
    if (typeof room !== "string" || room.length === 0 || room.length > 512) return;
    this.ensureSchema();
    const now = this.now();
    this.sql.exec("DELETE FROM socket_rooms WHERE at < ?", now - SOCKET_ROOM_RETENTION_MS);
    const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM socket_rooms").one().n;
    const known = this.sql.exec<{ at: number }>("SELECT at FROM socket_rooms WHERE room = ?", room).toArray()[0];
    // Bounded; refreshing a known room is cheap but skipped within a minute (sockets reconnect often).
    if (known && now - known.at < 60_000) return;
    if (!known && n >= MAX_SOCKET_ROOMS) return;
    this.sql.exec("INSERT INTO socket_rooms (room, at) VALUES (?, ?) ON CONFLICT(room) DO UPDATE SET at = excluded.at", room, now);
  }

  /** After a revocation / rotation: ask every room with this org's sockets to re-check them (best effort). */
  private async recheckRoomSockets(): Promise<void> {
    const now = this.now();
    const rooms = this.sql
      .exec<{ room: string }>("SELECT room FROM socket_rooms WHERE at >= ?", now - SOCKET_ROOM_RETENTION_MS)
      .toArray()
      .map((r) => r.room);
    if (rooms.length === 0) return;
    const org = this.orgId;
    await Promise.allSettled(rooms.map((room) => this.env.ROOM.get(this.env.ROOM.idFromName(room)).recheckSockets(org)));
  }

  private markRevoked(agentKey: string): void {
    this.sql.exec(
      `INSERT INTO agents (agent_key, harness, vendor, created_at, revoked) VALUES (?, NULL, NULL, ?, 1)
       ON CONFLICT(agent_key) DO UPDATE SET revoked = 1`,
      agentKey,
      this.now(),
    );
  }

  // -------------------------------------------------------------------------------------------
  // [ext] beyond PrincipalRPC
  // -------------------------------------------------------------------------------------------

  /**
   * Org-level revocation (L7): reject every token with iat < notBefore. Monotonic (an earlier cut-off never
   * replaces a later one). False if the org is not verified or notBefore is not a time up to now + skew.
   */
  async revokeAllTokens(notBefore: number, opId: string): Promise<boolean> {
    if (this.fresh) return false;
    const prior = this.opGet<boolean>("revokeAllTokens", opId);
    if (prior !== undefined) return prior;
    if (!Number.isSafeInteger(notBefore) || notBefore <= 0 || notBefore > this.now() + CLOCK_SKEW_MS) return false;
    if (!this.identityRow()?.pubkey) return false;
    this.setNotBefore(notBefore);
    const out = this.opPut("revokeAllTokens", opId, true);
    await this.recheckRoomSockets();
    return out;
  }

  private setNotBefore(notBefore: number): void {
    this.sql.exec(
      "UPDATE identity SET tokens_not_before = MAX(COALESCE(tokens_not_before, 0), ?) WHERE org_id = ?",
      notBefore,
      this.orgId,
    );
  }

  /**
   * Apply a revocation signed by the bound org key (POST /v1/principals/revoke). Checks: org matches, ts within
   * ORG_REQUEST_MAX_SKEW_MS of now, signature against the bound key, nonce unseen. Target ORG_REVOKE_ALL sets the
   * org-level cut-off to ts; otherwise the agent key is revoked. The identical request again is an idempotent
   * retry ("revoked", no new effect); a different request reusing a nonce is "replay". Nonces are kept for
   * longer than the accepted ts window, so an old request can never be re-applied after its nonce is pruned.
   */
  async applyOrgRevocation(rev: OrgRevocation, sig: string): Promise<OrgRevocationResult> {
    if (
      !rev ||
      rev.v !== 1 ||
      rev.op !== "revoke" ||
      rev.org !== this.orgId ||
      typeof rev.nonce !== "string" ||
      !ORG_NONCE_RE.test(rev.nonce) ||
      !Number.isSafeInteger(rev.ts) ||
      typeof rev.target !== "string" ||
      !(rev.target === ORG_REVOKE_ALL || ED25519_PUBKEY_RE.test(rev.target))
    )
      return "bad_request";
    if (Math.abs(this.now() - rev.ts) > ORG_REQUEST_MAX_SKEW_MS) return "stale";
    if (this.fresh) return "unverified";
    const id = this.identityRow();
    if (!id?.pubkey) return "unverified";
    if (!(await verifyOrgRevocationSignature(rev, sig, id.pubkey))) return "bad_signature";
    const now = this.now();
    const result = this.ctx.storage.transactionSync((): OrgRevocationResult => {
      // Re-check after the await: the key may have rotated meanwhile.
      if (this.identityRow()?.pubkey !== id.pubkey) return "bad_signature";
      this.sql.exec("DELETE FROM org_nonces WHERE at < ?", now - NONCE_RETENTION_MS);
      const seen = this.sql.exec<{ sig: string }>("SELECT sig FROM org_nonces WHERE nonce = ?", rev.nonce).toArray()[0];
      // The identical signed request again (a retry) is idempotent; anything else reusing the nonce is a replay.
      if (seen) return seen.sig === sig ? "revoked" : "replay";
      this.sql.exec("INSERT INTO org_nonces (nonce, sig, at) VALUES (?, ?, ?)", rev.nonce, sig, now);
      if (rev.target === ORG_REVOKE_ALL) this.setNotBefore(rev.ts);
      else this.markRevoked(rev.target);
      return "revoked";
    });
    if (result === "revoked") await this.recheckRoomSockets();
    return result;
  }

  /**
   * Write reputation. `nightly` = the dream worker's computeReputation output; `admin` = an operator override
   * (gateway/admin.ts); `rpc` = a write over the internal RoomsService route that is not the nightly run. Every write
   * appends to `reputation_audit`, served publicly by reputationHistory(). admin and rpc writes (overrides, H5 / M5)
   * are first appended to the transparency log as a ReputationOverrideRecord; if that append fails the call throws and
   * nothing is written here (retry with the same opId: the log dedupes on it). score is clamped to [0, 1]; cluster
   * must match TRUST_CLUSTER_RE. Returns false on bad input.
   */
  async setReputation(score: number, cluster: string, opId: string, source: ReputationSource = "nightly"): Promise<boolean> {
    const run = this.repQueue.then(
      () => this.setReputationOnce(score, cluster, opId, source),
      () => this.setReputationOnce(score, cluster, opId, source),
    );
    this.repQueue = run.catch(() => false);
    return run;
  }

  private async setReputationOnce(score: number, cluster: string, opId: string, source: ReputationSource): Promise<boolean> {
    if (
      typeof score !== "number" ||
      !Number.isFinite(score) ||
      typeof cluster !== "string" ||
      !TRUST_CLUSTER_RE.test(cluster) ||
      (source !== "nightly" && source !== "admin" && source !== "rpc")
    )
      return false;
    this.ensureSchema();
    const prior = this.opGet<boolean>("setReputation", opId);
    if (prior !== undefined) return prior;
    const s = Math.min(1, Math.max(0, score));
    const prevRow = () =>
      this.sql
        .exec<{ score: number; trust_cluster: string }>("SELECT score, trust_cluster FROM reputation WHERE id = 1")
        .toArray()[0];
    let logIndex: number | null = null;
    if (source !== "nightly") {
      const prev = prevRow();
      const at = this.now();
      const org = this.orgId;
      const record: ReputationOverrideRecord = {
        type: "reputation_override",
        event_id: "evt_" + ulid(at),
        org,
        source,
        score: s,
        cluster,
        prev_score: prev?.score ?? null,
        prev_cluster: prev?.trust_cluster ?? null,
        at,
      };
      const logOpId = await overrideLogOpId(opId, s, cluster, source);
      const log = this.env.LOG.get(this.env.LOG.idFromName(logShardName(logShardFor(""))));
      logIndex = (await log.appendAudit(record, logOpId)).index;
      // Re-check after the await: a concurrent retry of this opId may have been applied meanwhile.
      const again = this.opGet<boolean>("setReputation", opId);
      if (again !== undefined) return again;
    }
    const now = this.now();
    return this.ctx.storage.transactionSync(() => {
      const prev = prevRow();
      this.sql.exec(
        "INSERT OR REPLACE INTO reputation (id, score, trust_cluster, updated_at) VALUES (1, ?, ?, ?)",
        s,
        cluster,
        now,
      );
      this.sql.exec(
        "INSERT INTO reputation_audit (at, score, trust_cluster, prev_score, prev_cluster, source, log_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
        now,
        s,
        cluster,
        prev?.score ?? null,
        prev?.trust_cluster ?? null,
        source,
        logIndex,
      );
      return this.opPut("setReputation", opId, true);
    });
  }

  /** Public audit trail of reputation writes, newest first (GET /v1/principals/{org}/reputation-history). */
  async reputationHistory(limit = REPUTATION_HISTORY_LIMIT): Promise<ReputationHistoryEntry[]> {
    if (this.fresh) return [];
    const n = Math.max(1, Math.min(REPUTATION_HISTORY_LIMIT, Math.floor(Number(limit) || REPUTATION_HISTORY_LIMIT)));
    return this.sql
      .exec<{
        at: number;
        score: number;
        trust_cluster: string;
        prev_score: number | null;
        prev_cluster: string | null;
        source: ReputationSource;
        log_index: number | null;
      }>(
        "SELECT at, score, trust_cluster, prev_score, prev_cluster, source, log_index FROM reputation_audit ORDER BY seq DESC LIMIT ?",
        n,
      )
      .toArray()
      .map((r) => ({
        at: r.at,
        score: r.score,
        cluster: r.trust_cluster,
        prev_score: r.prev_score,
        prev_cluster: r.prev_cluster,
        source: r.source,
        log_index: r.log_index ?? null,
      }));
  }

  /** Public identity (the DO holds no private key). */
  async info(): Promise<PrincipalInfo> {
    if (this.fresh) {
      return {
        org_id: this.orgId,
        verified: false,
        verified_by: null,
        verified_at: null,
        pubkey: null,
        tokens_not_before: null,
        rotated_at: null,
      };
    }
    const id = this.identityRow();
    return {
      org_id: this.orgId,
      verified: !!id?.pubkey,
      verified_by: (id?.verified_by as PrincipalVerificationMethod | null | undefined) ?? null,
      verified_at: id?.verified_at ?? null,
      pubkey: id?.pubkey ?? null,
      tokens_not_before: id?.tokens_not_before ?? null,
      rotated_at: id?.rotated_at ?? null,
    };
  }
}
