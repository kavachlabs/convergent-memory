/**
 * Transparency-log verification for the local MCP server (REVIEW-2 M5). The gateway serves signed tree heads,
 * consistency proofs and inclusion proofs, but nothing in them is trustworthy until a client checks them:
 *
 *  - Pinned key: heads must be signed by the pinned log key (config `log_key` / ROOMS_LOG_KEY). With no key
 *    configured the first head's key is pinned (trust on first use) and persisted; a head signed by any other
 *    key is refused from then on.
 *  - Append-only: the last verified head is kept (log-head.json beside config.json). Every new head must be
 *    consistent with it (RFC 9162 consistency proof); a smaller tree, a same-size tree with another root or a
 *    failed proof is a fork or rollback and is refused.
 *  - Inclusion: a promoted claim served from the digest is only relied on when the log holds a promotion event
 *    for it, proven against the verified head.
 *
 * Every failure throws LogVerificationError (fail closed): the caller must not use the data.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalJson,
  isPublicKey,
  promotionMatchesDigestEntry,
  verifyConsistency,
  verifyInclusionProof,
  verifyTreeHead,
  type DigestEntry,
  type InclusionProof,
  type PromotionRecord,
  type TreeHead,
} from "@cm/shared";
import { configDir, ensureDir, saveConfig, writeSecret } from "./config";
import type { Gateway } from "./gateway";

export class LogVerificationError extends Error {
  constructor(readonly reason: string) {
    super(`log_verification_failed: ${reason}`);
  }
}

export interface DigestClaimRef {
  room: string;
  entry: DigestEntry;
}

export interface VerifyPromotedOptions {
  room?: string;
  digestVersion?: number;
}

export interface LogVerifier {
  /** Fetch + verify the current head (key pin, consistency with the last verified head), and remember it. */
  verifiedHead(): Promise<TreeHead>;
  /** Verify that each promoted claim is in the log, against the verified head, and matches the DigestEntry content. Throws LogVerificationError. */
  verifyPromoted(claims: readonly DigestClaimRef[], opts?: VerifyPromotedOptions): Promise<void>;
}

export interface LogVerifierOptions {
  gateway: Pick<Gateway, "logHead" | "logConsistency" | "logProof"> & Partial<Pick<Gateway, "roomProofs">>;
  dir?: string;
  /** Pinned key; undefined = trust on first use (persisted). */
  pinnedKey?: string;
}

const MAX_CACHE_ENTRIES = 256;
const headPath = (dir: string) => join(dir, "log-head.json");

async function readHead(dir: string): Promise<TreeHead | null> {
  try {
    return JSON.parse(await readFile(headPath(dir), "utf8")) as TreeHead;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new LogVerificationError("stored tree head is unreadable; remove log-head.json only if you accept re-trusting the log");
  }
}

export function createLogVerifier(o: LogVerifierOptions): LogVerifier {
  const dir = o.dir ?? configDir();
  const gw = o.gateway;
  let pinned = o.pinnedKey;
  let last: TreeHead | null | undefined; // undefined = not loaded yet
  const verifiedDigestCache = new Map<string, string>();
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => undefined);
    return p;
  };

  async function fetchOrFail<T>(what: string, f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (e instanceof LogVerificationError) throw e;
      throw new LogVerificationError(`${what} unavailable (${(e as Error).message})`);
    }
  }

  async function verifyHead(head: TreeHead, allowOlder = false): Promise<TreeHead> {
    if (pinned === undefined) {
      // Trust on first use: the head must at least be self-consistent, and its key becomes the pin.
      if (!head || !isPublicKey(head.log_key)) throw new LogVerificationError("tree head carries no valid log key");
      if (!(await verifyTreeHead(head))) throw new LogVerificationError("tree head signature is invalid");
      await ensureDir(dir);
      await saveConfig({ log_key: head.log_key }, dir);
      pinned = head.log_key;
    } else if (!(await verifyTreeHead(head, pinned))) {
      throw new LogVerificationError("tree head is not validly signed by the pinned log key");
    }
    if (last === undefined) last = await readHead(dir);
    if (last) {
      if (last.log_key !== pinned) throw new LogVerificationError("stored tree head was signed by a different key than the pinned one");
      if (head.tree_size < last.tree_size) {
        if (!allowOlder) throw new LogVerificationError("log shrank: tree head is older than the last verified head");
        const p = await fetchOrFail("consistency proof", () => gw.logConsistency(head.tree_size, last!.tree_size));
        if (
          p.from_size !== head.tree_size ||
          p.to_size !== last.tree_size ||
          p.from_root !== head.root ||
          p.to_root !== last.root ||
          !(await verifyConsistency(p.from_size, p.to_size, p.from_root, p.to_root, p.path))
        ) {
          throw new LogVerificationError("log history is inconsistent with the last verified head (fork or rewrite)");
        }
        return head;
      }
      if (head.tree_size === last.tree_size) {
        if (head.root !== last.root) throw new LogVerificationError("log forked: same tree size, different root");
      } else {
        const p = await fetchOrFail("consistency proof", () => gw.logConsistency(last!.tree_size, head.tree_size));
        if (
          p.from_size !== last.tree_size ||
          p.to_size !== head.tree_size ||
          p.from_root !== last.root ||
          p.to_root !== head.root ||
          !(await verifyConsistency(p.from_size, p.to_size, p.from_root, p.to_root, p.path))
        )
          throw new LogVerificationError("log history is inconsistent with the last verified head (fork or rewrite)");
      }
    }
    if (!last || head.tree_size !== last.tree_size || head.at > last.at) {
      await ensureDir(dir);
      await writeSecret(headPath(dir), JSON.stringify(head) + "\n");
      last = head;
    }
    return head;
  }

  const verifiedHead = () => serial(async () => verifyHead(await fetchOrFail("tree head", () => gw.logHead())));

  async function checkOne(ref: DigestClaimRef, head: TreeHead, suppliedProof?: InclusionProof): Promise<void> {
    const { room, entry } = ref;
    const proof = suppliedProof ?? (await fetchOrFail("inclusion proof", () => gw.logProof(entry.claim_id)));
    if (!(await verifyInclusionProof(proof))) throw new LogVerificationError(`inclusion proof for ${entry.claim_id} is invalid`);
    if (proof.event.type !== "promotion" || proof.claim_id !== entry.claim_id)
      throw new LogVerificationError(`log has no live promotion for ${entry.claim_id}`);
    if (proof.leaf_index !== entry.log_index) throw new LogVerificationError(`log index for ${entry.claim_id} does not match the digest`);
    // R3: bind the full DigestEntry payload to the logged PromotionRecord.
    if (!promotionMatchesDigestEntry(proof.event as PromotionRecord, room, entry))
      throw new LogVerificationError(`digest entry for ${entry.claim_id} does not match logged promotion`);
    // Tie the proof's tree to the verified head.
    if (proof.tree_size > head.tree_size) throw new LogVerificationError("inclusion proof is against a tree newer than the verified head");
    if (proof.tree_size === head.tree_size) {
      if (proof.root !== head.root) throw new LogVerificationError(`inclusion proof for ${entry.claim_id} does not match the verified root`);
      return;
    }
    const cp = await fetchOrFail("consistency proof", () => gw.logConsistency(proof.tree_size, head.tree_size));
    if (
      cp.from_size !== proof.tree_size ||
      cp.to_size !== head.tree_size ||
      cp.from_root !== proof.root ||
      cp.to_root !== head.root ||
      !(await verifyConsistency(cp.from_size, cp.to_size, cp.from_root, cp.to_root, cp.path))
    )
      throw new LogVerificationError(`inclusion proof for ${entry.claim_id} is not consistent with the verified head`);
  }

  return {
    verifiedHead,
    async verifyPromoted(claims, opts) {
      if (claims.length === 0) return;
      const room = opts?.room ?? claims[0]!.room;
      const singleRoom = claims.every((c) => c.room === room);
      const cacheKey = opts?.digestVersion !== undefined && singleRoom ? `${room}#${opts.digestVersion}` : undefined;
      const fingerprint = cacheKey ? canonicalJson(claims) : undefined;
      if (cacheKey && fingerprint && verifiedDigestCache.get(cacheKey) === fingerprint) {
        return;
      }

      if (singleRoom && typeof gw.roomProofs === "function") {
        const resp = await fetchOrFail("room proofs", () => gw.roomProofs!(room));
        if (opts?.digestVersion !== undefined && resp.digest_version < opts.digestVersion) {
          throw new LogVerificationError(
            `room proofs digest_version ${resp.digest_version} is older than digest_version ${opts.digestVersion}`,
          );
        }
        const head = await serial(() => verifyHead(resp.head, true));
        for (const c of claims) {
          const proof = resp.proofs?.[c.entry.claim_id];
          if (!proof) throw new LogVerificationError(`room proofs missing inclusion proof for ${c.entry.claim_id}`);
          await checkOne(c, head, proof);
        }
      } else {
        const head = await verifiedHead();
        for (const c of claims) await checkOne(c, head);
      }

      if (cacheKey && fingerprint) {
        if (verifiedDigestCache.size >= MAX_CACHE_ENTRIES) {
          const oldest = verifiedDigestCache.keys().next().value;
          if (oldest !== undefined) verifiedDigestCache.delete(oldest);
        }
        verifiedDigestCache.set(cacheKey, fingerprint);
      }
    },
  };
}
