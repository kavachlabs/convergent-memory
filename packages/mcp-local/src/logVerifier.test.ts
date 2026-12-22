import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  auditPathFromLeaves,
  canonicalJson,
  consistencyPathFromLeaves,
  generateKeyPair,
  leafHash,
  rootFromLeaves,
  signTreeHead,
  type ConsistencyProof,
  type DigestEntry,
  type InclusionProof,
  type PromotionEvent,
  type PromotionRecord,
  type RoomProofsResponse,
  type TreeHead,
} from "@cm/shared";
import { loadConfig } from "./config";
import type { Gateway } from "./gateway";
import { createLogVerifier, LogVerificationError } from "./logVerifier";

const ROOM = "web:docs.acme.dev/quickstart";
const cid = (n: number) => `clm_01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`;
const h64 = (c: string) => c.repeat(64);
const ev = (n: number, over: Partial<PromotionRecord> = {}): PromotionEvent =>
  ({
    type: "promotion",
    event_id: `evt_01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`,
    room: ROOM,
    claim_id: cid(n),
    cluster_id: `c_${n}`,
    error_sig: h64(String(n % 10)),
    section_hash: h64("a"),
    version_range: ">=5.0.0 <6",
    risk_tier: 1,
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "x-idempotency-key", value_kind: "uuid" },
    principals: ["dns:a.dev", "dns:b.dev", "dns:c.dev"],
    vendors: ["anthropic", "openai"],
    trust_clusters: ["dns:a.dev", "dns:b.dev"],
    contributions: [],
    at: n,
    digest_version: n,
    ...over,
  }) as unknown as PromotionEvent;

const digestEntry = (n: number, logIndex: number, over: Partial<DigestEntry> & Record<string, unknown> = {}): DigestEntry =>
  ({
    claim_id: cid(n),
    cluster_id: `c_${n}`,
    error_sig: h64(String(n % 10)),
    section_hash: h64("a"),
    version_range: ">=5.0.0 <6",
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "x-idempotency-key", value_kind: "uuid" },
    risk_tier: 1,
    state: "active",
    principals: 3,
    vendors: 2,
    evidence: { before_status: 400, after_status: 200 },
    promoted_at: n,
    log_index: logIndex,
    ...over,
  }) as DigestEntry;

/** An honest in-memory log signed by `key`. */
async function makeLog(key: { publicKey: string; privateKey: string }, events: PromotionEvent[]) {
  const hashes = await Promise.all(events.map((e) => leafHash(canonicalJson(e))));
  return {
    events,
    hashes,
    key,
    size: () => events.length,
    async head(size = events.length): Promise<TreeHead> {
      return signTreeHead({ tree_size: size, root: await rootFromLeaves(hashes.slice(0, size)), at: 1000 + size }, key.privateKey, key.publicKey);
    },
    async consistency(from: number, to: number): Promise<ConsistencyProof> {
      return {
        from_size: from,
        to_size: to,
        from_root: await rootFromLeaves(hashes.slice(0, from)),
        to_root: await rootFromLeaves(hashes.slice(0, to)),
        path: await consistencyPathFromLeaves(from, hashes.slice(0, to)),
      };
    },
    async proof(claim: string): Promise<InclusionProof> {
      const i = events.findIndex((e) => e.claim_id === claim);
      if (i < 0) throw new Error("404");
      return {
        claim_id: claim,
        event: events[i]!,
        leaf_index: i,
        leaf_hash: hashes[i]!,
        tree_size: events.length,
        audit_path: await auditPathFromLeaves(i, hashes),
        root: await rootFromLeaves(hashes),
      };
    },
  };
}
type Log = Awaited<ReturnType<typeof makeLog>>;

const gwOf = (log: Log, over: Partial<Pick<Gateway, "logHead" | "logConsistency" | "logProof" | "roomProofs">> = {}) => ({
  logHead: () => log.head(),
  logConsistency: (f: number, t: number) => log.consistency(f, t),
  logProof: (c: string) => log.proof(c),
  ...over,
});
const tmpDir = () => mkdtemp(join(tmpdir(), "cm-log-"));
const rejects = (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toThrow(re);

describe("log verifier: heads", () => {
  it("pins the first key (TOFU), persists it and the head, then accepts a consistent larger head", async () => {
    const key = await generateKeyPair();
    const dir = await tmpDir();
    const log = await makeLog(key, [ev(1), ev(2)]);
    const v = createLogVerifier({ gateway: gwOf(log), dir });
    expect((await v.verifiedHead()).tree_size).toBe(2);
    expect((await loadConfig(dir, {})).log_key).toBe(key.publicKey);
    expect(JSON.parse(await readFile(join(dir, "log-head.json"), "utf8")).tree_size).toBe(2);
    const log2 = await makeLog(key, [ev(1), ev(2), ev(3)]);
    const v2 = createLogVerifier({ gateway: gwOf(log2), dir, pinnedKey: key.publicKey });
    expect((await v2.verifiedHead()).tree_size).toBe(3);
  });

  it("rejects a head signed by a different key than the pinned one (swapped key)", async () => {
    const key = await generateKeyPair();
    const evil = await generateKeyPair();
    const dir = await tmpDir();
    const evilLog = await makeLog(evil, [ev(1)]);
    await rejects(createLogVerifier({ gateway: gwOf(evilLog), dir, pinnedKey: key.publicKey }).verifiedHead(), /pinned log key/);
    // and after TOFU on the honest key, a re-signed history under a new key is refused
    const honest = await makeLog(key, [ev(1)]);
    const v1 = createLogVerifier({ gateway: gwOf(honest), dir });
    await v1.verifiedHead();
    const v2 = createLogVerifier({ gateway: gwOf(evilLog), dir, pinnedKey: (await loadConfig(dir, {})).log_key });
    await rejects(v2.verifiedHead(), /pinned log key/);
  });

  it("rejects a head with a tampered root or signature", async () => {
    const key = await generateKeyPair();
    const log = await makeLog(key, [ev(1), ev(2)]);
    const bad = { ...(await log.head()), root: "ab".repeat(32) };
    await rejects(createLogVerifier({ gateway: gwOf(log, { logHead: async () => bad }), dir: await tmpDir(), pinnedKey: key.publicKey }).verifiedHead(), /pinned log key/);
  });

  it("rejects a forked history (same prefix size, different leaves) via the consistency check", async () => {
    const key = await generateKeyPair();
    const dir = await tmpDir();
    const v = createLogVerifier({ gateway: gwOf(await makeLog(key, [ev(1), ev(2)])), dir, pinnedKey: key.publicKey });
    await v.verifiedHead();
    // The operator rewrote leaf 2 (same key, validly signed) and extended the log.
    const fork = await makeLog(key, [ev(1), ev(9), ev(3)]);
    // an honest-looking consistency proof from the fork cannot match the stored root
    const v2 = createLogVerifier({ gateway: gwOf(fork), dir, pinnedKey: key.publicKey });
    await rejects(v2.verifiedHead(), /inconsistent/);
    // same size, different root
    const sameSize = await makeLog(key, [ev(1), ev(8)]);
    await rejects(createLogVerifier({ gateway: gwOf(sameSize), dir, pinnedKey: key.publicKey }).verifiedHead(), /forked/);
  });

  it("rejects a shrinking log and a tampered consistency path", async () => {
    const key = await generateKeyPair();
    const dir = await tmpDir();
    const big = await makeLog(key, [ev(1), ev(2), ev(3)]);
    await createLogVerifier({ gateway: gwOf(big), dir, pinnedKey: key.publicKey }).verifiedHead();
    const small = await makeLog(key, [ev(1), ev(2)]);
    await rejects(createLogVerifier({ gateway: gwOf(small), dir, pinnedKey: key.publicKey }).verifiedHead(), /shrank/);
    const dir2 = await tmpDir();
    const old = await makeLog(key, [ev(1), ev(2)]);
    await createLogVerifier({ gateway: gwOf(old), dir: dir2, pinnedKey: key.publicKey }).verifiedHead();
    const tampered = gwOf(big, {
      logConsistency: async (f, t) => {
        const p = await big.consistency(f, t);
        return { ...p, path: p.path.map((h) => h.replace(/^./, (c) => (c === "0" ? "1" : "0"))) };
      },
    });
    await rejects(createLogVerifier({ gateway: tampered, dir: dir2, pinnedKey: key.publicKey }).verifiedHead(), /inconsistent/);
  });

  it("fails closed when the log is unreachable", async () => {
    const key = await generateKeyPair();
    const log = await makeLog(key, [ev(1)]);
    const v = createLogVerifier({ gateway: gwOf(log, { logHead: async () => { throw new Error("gateway 503 unavailable"); } }), dir: await tmpDir(), pinnedKey: key.publicKey });
    await expect(v.verifiedHead()).rejects.toBeInstanceOf(LogVerificationError);
  });
});

describe("log verifier: inclusion", () => {
  it("accepts a valid proof and rejects a tampered audit path, a wrong root and a wrong index", async () => {
    const key = await generateKeyPair();
    const log = await makeLog(key, [ev(1), ev(2), ev(3), ev(4), ev(5)]);
    const ok = async (over?: Partial<Pick<Gateway, "logProof" | "roomProofs">>) => {
      const dir = await tmpDir();
      return createLogVerifier({ gateway: gwOf(log, over), dir, pinnedKey: key.publicKey });
    };
    await expect((await ok()).verifyPromoted([{ room: ROOM, entry: digestEntry(3, 2) }])).resolves.toBeUndefined();

    const flip = (h: string) => h.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    const tamperedPath = await ok({ logProof: async (c) => { const p = await log.proof(c); return { ...p, audit_path: p.audit_path.map(flip) }; } });
    await rejects(tamperedPath.verifyPromoted([{ room: ROOM, entry: digestEntry(3, 2) }]), /invalid/);

    const wrongRoot = await ok({ logProof: async (c) => ({ ...(await log.proof(c)), root: "cd".repeat(32) }) });
    await rejects(wrongRoot.verifyPromoted([{ room: ROOM, entry: digestEntry(3, 2) }]), /invalid/);

    await rejects((await ok()).verifyPromoted([{ room: ROOM, entry: digestEntry(3, 4) }]), /does not match the digest/);

    const swappedEvent = await ok({ logProof: async () => log.proof(cid(2)) });
    await rejects(swappedEvent.verifyPromoted([{ room: ROOM, entry: digestEntry(3, 1) }]), /no live promotion/);
  });

  it("proves inclusion from an older tree via a consistency proof, and rejects a proof from a forked tree", async () => {
    const key = await generateKeyPair();
    const full = await makeLog(key, [ev(1), ev(2), ev(3), ev(4), ev(5)]);
    const older = await makeLog(key, [ev(1), ev(2), ev(3)]);
    const dir = await tmpDir();
    const v = createLogVerifier({ gateway: gwOf(full, { logProof: (c) => older.proof(c) }), dir, pinnedKey: key.publicKey });
    await expect(v.verifyPromoted([{ room: ROOM, entry: digestEntry(2, 1) }])).resolves.toBeUndefined();
    const forked = await makeLog(key, [ev(1), ev(2), ev(7)]);
    const v2 = createLogVerifier({ gateway: gwOf(full, { logProof: (c) => forked.proof(c) }), dir: await tmpDir(), pinnedKey: key.publicKey });
    await rejects(v2.verifyPromoted([{ room: ROOM, entry: digestEntry(2, 1) }]), /not consistent/);
  });

  it("rejects a claim whose latest log event is not a promotion", async () => {
    const key = await generateKeyPair();
    const demo = { type: "demotion", claim_id: cid(1), cluster_id: "c", at: 2, digest_version: 2, from: "promoted", to: "contested", reason: "failed_receipts" } as unknown as PromotionEvent;
    const log = await makeLog(key, [demo]);
    const v = createLogVerifier({ gateway: gwOf(log), dir: await tmpDir(), pinnedKey: key.publicKey });
    await rejects(v.verifyPromoted([{ room: ROOM, entry: digestEntry(1, 0) }]), /no live promotion/);
  });

  it("R3: rejects tampered digest payloads that do not match the logged promotion", async () => {
    const key = await generateKeyPair();
    const log = await makeLog(key, [ev(1), ev(2)]);
    const v = createLogVerifier({ gateway: gwOf(log), dir: await tmpDir(), pinnedKey: key.publicKey });
    await expect(v.verifyPromoted([{ room: ROOM, entry: digestEntry(1, 0) }])).resolves.toBeUndefined();

    // Tampered fix, room, error_sig, section_hash, version_range, kind, risk_tier, principals, vendors must all fail closed.
    const tamperedCases: [string, string, Partial<DigestEntry> & Record<string, unknown>][] = [
      ["tampered fix", ROOM, { fix: { symbol: "POST /v2/charge", header: "x-evil-header", value_kind: "uuid" } }],
      ["tampered room", "web:evil.example/quickstart", {}],
      ["tampered error_sig", ROOM, { error_sig: h64("f") }],
      ["tampered section_hash", ROOM, { section_hash: h64("f") }],
      ["tampered version_range", ROOM, { version_range: ">=1.0.0 <9" }],
      ["tampered kind", ROOM, { kind: "remove_param", fix: { symbol: "POST /v2/charge", param: "x" } }],
      ["tampered risk_tier", ROOM, { risk_tier: 2 }],
      ["tampered principals", ROOM, { principals: 99 }],
      ["tampered vendors", ROOM, { vendors: 1 }],
    ];
    for (const [label, r, over] of tamperedCases) {
      await expect(v.verifyPromoted([{ room: r, entry: digestEntry(1, 0, over) }]), label).rejects.toThrow(/does not match logged promotion/);
    }
  });

  it("R2: verifies all claims via roomProofs when wired and caches per (room, digest_version)", async () => {
    const key = await generateKeyPair();
    const log = await makeLog(key, [ev(1), ev(2)]);
    const logHead = vi.fn(() => log.head());
    const logProof = vi.fn((c: string) => log.proof(c));
    const roomProofs = vi.fn(async (): Promise<RoomProofsResponse> => ({
      digest_version: 7,
      head: await log.head(),
      proofs: {
        [cid(1)]: await log.proof(cid(1)),
        [cid(2)]: await log.proof(cid(2)),
      },
    }));
    const v = createLogVerifier({
      gateway: { logHead, logConsistency: (f, t) => log.consistency(f, t), logProof, roomProofs },
      dir: await tmpDir(),
      pinnedKey: key.publicKey,
    });
    const claims = [
      { room: ROOM, entry: digestEntry(1, 0) },
      { room: ROOM, entry: digestEntry(2, 1) },
    ];
    await v.verifyPromoted(claims, { room: ROOM, digestVersion: 7 });
    expect(roomProofs).toHaveBeenCalledTimes(1);
    expect(logHead).not.toHaveBeenCalled();
    expect(logProof).not.toHaveBeenCalled();

    // Repeated lookup for same (room, digest_version) makes zero extra log calls.
    await v.verifyPromoted(claims, { room: ROOM, digestVersion: 7 });
    expect(roomProofs).toHaveBeenCalledTimes(1);

    // Missing proof in roomProofs fails closed; stale digest_version also fails closed.
    await rejects(
      v.verifyPromoted([...claims, { room: ROOM, entry: digestEntry(3, 2) }], { room: ROOM, digestVersion: 7 }),
      /missing inclusion proof/,
    );
    await rejects(
      v.verifyPromoted(claims, { room: ROOM, digestVersion: 8 }),
      /older than digest_version 8/,
    );
  });
});
