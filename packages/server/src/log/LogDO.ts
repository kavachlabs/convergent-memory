/**
 * Log Durable Object (T4). One per shard (idFromName(logShardName(n))): append-only RFC 6962 Merkle
 * transparency log over canonicalJson(event) leaves, where an event is a PromotionEvent (append) or a
 * ReputationOverrideRecord (appendAudit, H5 / M5: every admin / rpc reputation override). Both share one tree,
 * one sequence of signed heads and the same proof routes; discriminate a leaf on `event.type`.
 *
 * Storage (SQLite):
 *   entries(idx PK, leaf_hash, event_json, claim_id, at)  -- at = server append time (ms); claim_id holds the
 *                                                            event_id for a reputation_override leaf
 *   ops(op_id PK, idx, root)                              -- opId dedupe; returns the original result
 *   nodes(level, pos, hash)                               -- every COMPLETE subtree hash, level 0 = leaf
 *   published(tree_size PK, root, at, sig, delivered)     -- signed heads handed to the root publisher
 * Append writes O(log n) nodes (the carry chain); root and proofs read O(log n) nodes. The tree is
 * never recomputed from leaves.
 *
 * Tree heads are signed with LOG_SIGNING_KEY (base64url PKCS#8 Ed25519, the shared/sign.ts format) over
 * treeHeadSigningInput. The log fails closed: head(), consistency() and publishRoot() throw when the key is
 * missing or malformed, so an unsigned head is never served. append() and proofs do not need the key.
 */

import { DurableObject } from "cloudflare:workers";
import {
  HEX64_RE,
  ORG_ID_RE,
  PKCS8_PRIVKEY_RE,
  TRUST_CLUSTER_RE,
  canonicalJson,
  consistencyPath,
  publicKeyOfPkcs8,
  signTreeHead,
} from "@cm/shared";
import type {
  ConsistencyProof,
  InclusionProof,
  LogEntry,
  LogLeafEvent,
  LogRPC,
  PromotionEvent,
  ReputationOverrideRecord,
  ReputationRunRecord,
  TreeHead,
} from "@cm/shared";
import type { Env } from "../env";
import { auditPath, emptyRoot, leafHash, nodeHash, type RangeHash } from "@cm/shared";
import { createHttpRootPublisher } from "./publish";

/** Log settings, read from the worker env (declared in env.ts). */
export type LogEnv = Pick<Env, "LOG_SIGNING_KEY" | "LOG_PUBLISH_URL" | "LOG_PUBLISH_TOKEN">;

/**
 * External root publication hook (transparency witness, archive service, webhook). The default comes from
 * LOG_PUBLISH_URL (createHttpRootPublisher); with it unset, publication is pull-based: auditors fetch
 * GET /v1/log/head (see deploy/README "Publishing tree heads" for the git / static-file option).
 * A hook throws on failure; publishRoot records the failure and retries on an alarm.
 */
export type RootPublisher = (head: TreeHead, signedReady: { payload: string }) => Promise<void>;

/** Retry delay after a failed external publication. */
export const PUBLISH_RETRY_MS = 15 * 60_000;

export class LogKeyError extends Error {
  constructor(msg = "LOG_SIGNING_KEY is missing or malformed") {
    super(msg);
    this.name = "LogKeyError";
  }
}

interface EntryRow extends Record<string, SqlStorageValue> {
  idx: number;
  leaf_hash: string;
  event_json: string;
  claim_id: string;
  at: number;
}

export class LogDO extends DurableObject<Env> implements LogRPC {
  /** External publisher. Defaults to the LOG_PUBLISH_URL publisher, or null (pull-only) when unset. */
  publishHook: RootPublisher | null;

  private queue: Promise<unknown> = Promise.resolve();
  private signer: Promise<{ priv: string; pub: string }> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        idx INTEGER PRIMARY KEY, leaf_hash TEXT NOT NULL, event_json TEXT NOT NULL,
        claim_id TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS entries_claim ON entries(claim_id, idx);
      CREATE TABLE IF NOT EXISTS ops (op_id TEXT PRIMARY KEY, idx INTEGER NOT NULL, root TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS nodes (
        level INTEGER NOT NULL, pos INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (level, pos));
      CREATE TABLE IF NOT EXISTS published (tree_size INTEGER PRIMARY KEY, root TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    const cols = new Set(ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(published)").toArray().map((r) => r.name));
    if (!cols.has("sig")) ctx.storage.sql.exec("ALTER TABLE published ADD COLUMN sig TEXT");
    if (!cols.has("log_key")) ctx.storage.sql.exec("ALTER TABLE published ADD COLUMN log_key TEXT");
    if (!cols.has("delivered")) ctx.storage.sql.exec("ALTER TABLE published ADD COLUMN delivered INTEGER NOT NULL DEFAULT 0");
    const le: LogEnv = env;
    this.publishHook = le.LOG_PUBLISH_URL
      ? createHttpRootPublisher({ url: le.LOG_PUBLISH_URL, ...(le.LOG_PUBLISH_TOKEN ? { token: le.LOG_PUBLISH_TOKEN } : {}) })
      : null;
  }

  /** The log's signing key pair, from LOG_SIGNING_KEY. Throws LogKeyError when missing or malformed (fail closed). */
  private keys(): Promise<{ priv: string; pub: string }> {
    if (!this.signer) {
      const priv = this.env.LOG_SIGNING_KEY;
      this.signer =
        typeof priv === "string" && PKCS8_PRIVKEY_RE.test(priv)
          ? publicKeyOfPkcs8(priv).then(
              (pub) => ({ priv, pub }),
              () => {
                throw new LogKeyError();
              },
            )
          : Promise.reject(new LogKeyError());
      this.signer.catch(() => {
        this.signer = null;
      });
    }
    return this.signer;
  }

  /** Serialise mutations: hashing is async, and the tree state must not change between read and write. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private size(): number {
    const row = this.ctx.storage.sql.exec<{ n: number | null }>("SELECT MAX(idx) + 1 AS n FROM entries").one();
    return row.n ?? 0;
  }

  private node(level: number, pos: number): string {
    const rows = this.ctx.storage.sql
      .exec<{ hash: string }>("SELECT hash FROM nodes WHERE level = ? AND pos = ?", level, pos)
      .toArray();
    if (rows.length === 0) throw new Error(`log corrupt: missing node ${level}/${pos}`);
    return rows[0]!.hash;
  }

  /** Hash of leaves [start, start+len) using stored complete subtrees. O(log n) lookups. */
  private rangeHash: RangeHash = async (start, len) => {
    if ((len & (len - 1)) === 0 && start % len === 0) return this.node(Math.log2(len), start / len);
    // Non power of two (right edge): split exactly as RFC 6962 does.
    let k = 1;
    while (k * 2 < len) k *= 2;
    return nodeHash(await this.rangeHash(start, k), await this.rangeHash(start + k, len - k));
  };

  private async rootAt(size: number): Promise<string> {
    return size === 0 ? emptyRoot() : this.rangeHash(0, size);
  }

  async append(e: PromotionEvent, opId: string): Promise<{ index: number; root: string }> {
    return this.appendLeaf(() => canonicalJson(e), () => e.claim_id, opId);
  }

  /**
   * [ext] Append a reputation override (H5 / M5) or reputation run commitment (R4): called by the Principal DO
   * before applying an admin/rpc write, or by RoomsService.computeReputation. Idempotent per opId only when the
   * incoming leaf hash matches the stored leaf; rejects with Error("op_conflict") if opId collides with different
   * leaf contents (R12). Throws Error("bad_record") on a malformed record.
   */
  async appendAudit(e: ReputationOverrideRecord | ReputationRunRecord, opId: string): Promise<{ index: number; root: string }> {
    if (!e || typeof opId !== "string" || opId.length === 0 || opId.length > 512) throw new Error("bad_record");
    if (e.type === "reputation_run") {
      const ok =
        typeof e.event_id === "string" &&
        /^evt_[0-9A-HJKMNP-TV-Z]{26}$/.test(e.event_id) &&
        typeof e.edges_hash === "string" &&
        HEX64_RE.test(e.edges_hash) &&
        typeof e.edge_count === "number" &&
        Number.isSafeInteger(e.edge_count) &&
        e.edge_count >= 0 &&
        typeof e.principal_count === "number" &&
        Number.isSafeInteger(e.principal_count) &&
        e.principal_count >= 0 &&
        Array.isArray(e.founders) &&
        e.founders.every((f) => typeof f === "string" && ORG_ID_RE.test(f)) &&
        Number.isSafeInteger(e.at);
      if (!ok) throw new Error("bad_record");
      const leaf: ReputationRunRecord = {
        type: "reputation_run",
        event_id: e.event_id,
        edges_hash: e.edges_hash,
        edge_count: e.edge_count,
        principal_count: e.principal_count,
        founders: [...e.founders],
        at: e.at,
      };
      return this.appendLeaf(() => canonicalJson(leaf), () => leaf.event_id, opId);
    }
    const ok =
      e.type === "reputation_override" &&
      typeof e.event_id === "string" &&
      /^evt_[0-9A-HJKMNP-TV-Z]{26}$/.test(e.event_id) &&
      typeof e.org === "string" &&
      ORG_ID_RE.test(e.org) &&
      (e.source === "admin" || e.source === "rpc") &&
      typeof e.score === "number" &&
      Number.isFinite(e.score) &&
      e.score >= 0 &&
      e.score <= 1 &&
      typeof e.cluster === "string" &&
      TRUST_CLUSTER_RE.test(e.cluster) &&
      (e.prev_score === null || (typeof e.prev_score === "number" && Number.isFinite(e.prev_score))) &&
      (e.prev_cluster === null || typeof e.prev_cluster === "string") &&
      Number.isSafeInteger(e.at);
    if (!ok) throw new Error("bad_record");
    // Only the known fields go into the leaf.
    const leaf: ReputationOverrideRecord = {
      type: "reputation_override",
      event_id: e.event_id,
      org: e.org,
      source: e.source,
      score: e.score,
      cluster: e.cluster,
      prev_score: e.prev_score,
      prev_cluster: e.prev_cluster,
      at: e.at,
    };
    return this.appendLeaf(() => canonicalJson(leaf), () => leaf.event_id, opId);
  }

  private appendLeaf(toJson: () => string, key: () => string, opId: string): Promise<{ index: number; root: string }> {
    return this.serial(async () => {
      const sql = this.ctx.storage.sql;
      const json = toJson();
      const lh = await leafHash(json);
      const dup = sql.exec<{ idx: number; root: string }>("SELECT idx, root FROM ops WHERE op_id = ?", opId).toArray();
      if (dup.length > 0) {
        const stored = sql.exec<{ leaf_hash: string }>("SELECT leaf_hash FROM entries WHERE idx = ?", dup[0]!.idx).toArray()[0];
        if (!stored || stored.leaf_hash !== lh) throw new Error("op_conflict");
        return { index: dup[0]!.idx, root: dup[0]!.root };
      }

      const index = this.size();
      // Carry chain: node (level, pos) is complete when pos is odd, so combine with its left sibling.
      const newNodes: Array<[number, number, string]> = [[0, index, lh]];
      let cur = lh;
      let level = 0;
      let pos = index;
      while (pos % 2 === 1) {
        const left = this.node(level, pos - 1);
        cur = await nodeHash(left, cur);
        level++;
        pos = (pos - 1) / 2;
        newNodes.push([level, pos, cur]);
      }
      // Root over index+1 leaves: peaks right-to-left. Computed against the pending nodes in memory.
      const pending = new Map(newNodes.map(([l, p, h]) => [`${l}/${p}`, h]));
      const lookup = (l: number, p: number) => pending.get(`${l}/${p}`) ?? this.node(l, p);
      const rh = async (start: number, len: number): Promise<string> => {
        if ((len & (len - 1)) === 0 && start % len === 0) return lookup(Math.log2(len), start / len);
        let k = 1;
        while (k * 2 < len) k *= 2;
        return nodeHash(await rh(start, k), await rh(start + k, len - k));
      };
      const root = await rh(0, index + 1);

      this.ctx.storage.transactionSync(() => {
        for (const [l, p, h] of newNodes) sql.exec("INSERT INTO nodes (level, pos, hash) VALUES (?, ?, ?)", l, p, h);
        sql.exec(
          "INSERT INTO entries (idx, leaf_hash, event_json, claim_id, at) VALUES (?, ?, ?, ?, ?)",
          index, lh, json, key(), Date.now(),
        );
        sql.exec("INSERT INTO ops (op_id, idx, root) VALUES (?, ?, ?)", opId, index, root);
      });
      return { index, root };
    });
  }

  /** `event` may be any LogLeafEvent (PromotionEvent, ReputationOverrideRecord, ReputationRunRecord). */
  private toEntry(r: EntryRow): LogEntry {
    return {
      index: r.idx,
      leaf_hash: r.leaf_hash,
      event: JSON.parse(r.event_json) as LogLeafEvent,
      appended_at: r.at,
    };
  }

  async proof(claimId: string): Promise<InclusionProof> {
    const p = await this.findProof(claimId);
    if (!p) throw new Error(`no log entry for claim ${claimId}`);
    return p;
  }

  /** Like proof(), but null (not a rejection) when the claim has no log entry: the gateway's 404 path. */
  async findProof(claimId: string): Promise<InclusionProof | null> {
    if (typeof claimId !== "string") return null;
    const rows = this.ctx.storage.sql
      .exec<EntryRow>("SELECT * FROM entries WHERE claim_id = ? ORDER BY idx DESC LIMIT 1", claimId)
      .toArray();
    if (rows.length === 0) return null;
    const entry = this.toEntry(rows[0]!);
    const size = this.size();
    const path = await auditPath(entry.index, size, this.rangeHash);
    return {
      claim_id: claimId,
      event: entry.event,
      leaf_index: entry.index,
      leaf_hash: entry.leaf_hash,
      tree_size: size,
      audit_path: path,
      root: await this.rootAt(size),
    };
  }

  /** R2: batch inclusion proofs for a set of claimIds against one tree size/root (missing claims omitted). */
  async proofs(claimIds: string[]): Promise<Record<string, InclusionProof>> {
    if (!Array.isArray(claimIds) || claimIds.length === 0) return {};
    const ids = [...new Set(claimIds.filter((c): c is string => typeof c === "string" && c.length > 0 && c.length <= 128))].slice(0, 1000);
    if (ids.length === 0) return {};
    const size = this.size();
    if (size === 0) return {};
    const root = await this.rootAt(size);
    const out: Record<string, InclusionProof> = {};
    for (const claimId of ids) {
      const rows = this.ctx.storage.sql
        .exec<EntryRow>("SELECT * FROM entries WHERE claim_id = ? ORDER BY idx DESC LIMIT 1", claimId)
        .toArray();
      if (rows.length === 0) continue;
      const entry = this.toEntry(rows[0]!);
      if (entry.index >= size) continue;
      const path = await auditPath(entry.index, size, this.rangeHash);
      out[claimId] = {
        claim_id: claimId,
        event: entry.event,
        leaf_index: entry.index,
        leaf_hash: entry.leaf_hash,
        tree_size: size,
        audit_path: path,
        root,
      };
    }
    return out;
  }

  async entry(index: number): Promise<LogEntry | null> {
    if (!Number.isInteger(index) || index < 0) return null;
    const rows = this.ctx.storage.sql.exec<EntryRow>("SELECT * FROM entries WHERE idx = ?", index).toArray();
    return rows.length ? this.toEntry(rows[0]!) : null;
  }

  /** Signed head over the current tree. Throws LogKeyError without LOG_SIGNING_KEY. */
  async head(): Promise<TreeHead> {
    const { priv, pub } = await this.keys();
    const size = this.size();
    return signTreeHead({ tree_size: size, root: await this.rootAt(size), at: Date.now() }, priv, pub);
  }

  /**
   * RFC 6962 consistency proof between tree sizes `from` and `to` (0 <= from <= to <= current size); null when out of
   * range. Clients pair it with two signed heads to check the log only ever appended. Throws LogKeyError without a key
   * (the proof is useless without a signed head to anchor it, and the log never half-serves).
   */
  async consistency(from: number, to: number): Promise<ConsistencyProof | null> {
    await this.keys();
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from > to) return null;
    if (to > this.size()) return null;
    return {
      from_size: from,
      to_size: to,
      from_root: await this.rootAt(from),
      to_root: await this.rootAt(to),
      path: await consistencyPath(from, to, this.rangeHash),
    };
  }

  /**
   * Daily root publication (dream nightly pass via RoomsService.publishRoot, or the retry alarm). Signs the current
   * head, records it in `published`, and hands it to the external publisher when one is configured. `payload` is
   * canonicalJson(head) (kept for older callers; the signature is over treeHeadSigningInput, not this string).
   * A failed delivery is recorded (delivered = 0) and retried on an alarm; this method never throws on delivery.
   */
  async publishRoot(): Promise<{ head: TreeHead; payload: string; published: boolean }> {
    const head = await this.head();
    const payload = canonicalJson(head);
    const sql = this.ctx.storage.sql;
    sql.exec(
      "INSERT OR IGNORE INTO published (tree_size, root, at, sig, log_key) VALUES (?, ?, ?, ?, ?)",
      head.tree_size, head.root, head.at, head.sig, head.log_key,
    );
    if (!this.publishHook) return { head, payload, published: false };
    try {
      await this.publishHook(head, { payload });
      sql.exec("UPDATE published SET delivered = 1 WHERE tree_size = ?", head.tree_size);
      return { head, payload, published: true };
    } catch (e) {
      console.error(JSON.stringify({ level: "error", msg: "log_publish_failed", tree_size: head.tree_size, err: String(e).slice(0, 200) }));
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + PUBLISH_RETRY_MS);
      return { head, payload, published: false };
    }
  }

  /** Retry a failed external publication (a newer head supersedes the failed one). */
  override async alarm(): Promise<void> {
    await this.publishRoot();
  }
}
