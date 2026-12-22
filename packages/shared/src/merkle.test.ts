import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical";
import type { DigestEntry } from "./claim";
import { overrideLogOpId, type PromotionRecord, type ReputationRunRecord } from "./events";
import { OP_ID_RE, utf8 } from "./ids";
import {
  TREE_HEAD_TAG,
  auditPathFromLeaves,
  consistencyPathFromLeaves,
  emptyRoot,
  leafHash,
  promotionMatchesDigestEntry,
  publicKeyOfPkcs8,
  rootFromLeaves,
  signTreeHead,
  treeHeadSigningInput,
  verifyConsistency,
  verifyConsistencyProof,
  verifyInclusionProof,
  verifyTreeHead,
} from "./merkle";
import { claimSigningInput, generateKeyPair, receiptSigningInput, verifyBytes } from "./sign";
import { agentTokenSigningInput } from "./identity";

const mk = (n: number) => Promise.all(Array.from({ length: n }, (_, i) => leafHash(`leaf-${i}`)));
const flip = (h: string) => (h[0] === "0" ? "1" : "0") + h.slice(1);

describe("consistency proofs (RFC 6962 2.1.2)", () => {
  it("every pair of sizes 0..24 verifies", async () => {
    const all = await mk(24);
    const roots = [await emptyRoot()];
    for (let n = 1; n <= 24; n++) roots.push(await rootFromLeaves(all.slice(0, n)));
    for (let n = 0; n <= 24; n++) {
      for (let m = 0; m <= n; m++) {
        const path = await consistencyPathFromLeaves(m, all.slice(0, n));
        expect(await verifyConsistency(m, n, roots[m]!, roots[n]!, path), `m=${m} n=${n}`).toBe(true);
        if (m > 0 && m < n) {
          // A different old root is never consistent.
          expect(await verifyConsistency(m, n, flip(roots[m]!), roots[n]!, path)).toBe(false);
        }
      }
    }
  });

  it("known proof sizes: 1->8 has 3 hashes, 6->8 has 3, 4->8 has 1", async () => {
    const ls = await mk(8);
    expect(await consistencyPathFromLeaves(1, ls)).toHaveLength(3);
    expect(await consistencyPathFromLeaves(6, ls)).toHaveLength(3);
    expect(await consistencyPathFromLeaves(4, ls)).toHaveLength(1);
  });

  it("property: random (m, n) verify; tampering, truncation and forks fail", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 160 }), fc.nat(), fc.nat(), async (n, a, b) => {
        const ls = await mk(n);
        const m = 1 + (a % n);
        const from = await rootFromLeaves(ls.slice(0, m));
        const to = await rootFromLeaves(ls);
        const path = await consistencyPathFromLeaves(m, ls);
        expect(await verifyConsistency(m, n, from, to, path)).toBe(true);
        expect(await verifyConsistencyProof({ from_size: m, to_size: n, from_root: from, to_root: to, path })).toBe(true);
        expect(await verifyConsistency(m, n, from, flip(to), path)).toBe(false);
        if (m < n) {
          expect(await verifyConsistency(m, n, flip(from), to, path)).toBe(false);
          if (path.length > 0) {
            const j = b % path.length;
            expect(await verifyConsistency(m, n, from, to, path.map((p, k) => (k === j ? flip(p) : p)))).toBe(false);
            expect(await verifyConsistency(m, n, from, to, path.slice(0, -1))).toBe(false);
            expect(await verifyConsistency(m, n, from, to, [...path, path[0]!])).toBe(false);
          }
          // A fork: same size n, but one earlier leaf rewritten. Its root cannot be proven consistent.
          const forked = [...ls];
          forked[b % m] = await leafHash("rewritten");
          const forkRoot = await rootFromLeaves(forked);
          expect(await verifyConsistency(m, n, from, forkRoot, path)).toBe(false);
        }
      }),
      { numRuns: 120 },
    );
  });

  it("edge cases and malformed input never throw", async () => {
    const e = await emptyRoot();
    const ls = await mk(5);
    const r = await rootFromLeaves(ls);
    expect(await verifyConsistency(0, 5, e, r, [])).toBe(true);
    expect(await verifyConsistency(0, 5, r, r, [])).toBe(false);
    expect(await verifyConsistency(5, 5, r, r, [])).toBe(true);
    expect(await verifyConsistency(5, 5, r, r, [r])).toBe(false);
    expect(await verifyConsistency(6, 5, r, r, [])).toBe(false);
    expect(await verifyConsistency(2, 5, r, r, [])).toBe(false);
    expect(await verifyConsistency(-1, 5, r, r, [])).toBe(false);
    expect(await verifyConsistency(2, 5, "zz", r, ["x"])).toBe(false);
    expect(await verifyConsistency(2, 5, r, r, null as never)).toBe(false);
    expect(await verifyConsistencyProof(null as never)).toBe(false);
  });
});

describe("signed tree heads", () => {
  it("sign, verify, pin the key; any field change fails", async () => {
    const kp = await generateKeyPair();
    expect(await publicKeyOfPkcs8(kp.privateKey)).toBe(kp.publicKey);
    const root = await rootFromLeaves(await mk(3));
    const h = await signTreeHead({ tree_size: 3, root, at: 1234 }, kp.privateKey, kp.publicKey);
    expect(h).toMatchObject({ tree_size: 3, root, at: 1234, log_key: kp.publicKey });
    expect(await verifyTreeHead(h)).toBe(true);
    expect(await verifyTreeHead(h, kp.publicKey)).toBe(true);
    const other = await generateKeyPair();
    expect(await verifyTreeHead(h, other.publicKey)).toBe(false);
    expect(await verifyTreeHead({ ...h, tree_size: 4 })).toBe(false);
    expect(await verifyTreeHead({ ...h, root: flip(root) })).toBe(false);
    expect(await verifyTreeHead({ ...h, at: 1235 })).toBe(false);
    expect(await verifyTreeHead({ ...h, log_key: other.publicKey })).toBe(false);
    expect(await verifyTreeHead({ ...h, tree_size: -1 })).toBe(false);
    expect(await verifyTreeHead(null as never)).toBe(false);
  });

  it("the signing input is structurally disjoint from claim, receipt and token inputs", async () => {
    const root = "a".repeat(64);
    const input = treeHeadSigningInput({ tree_size: 1, root, at: 2 });
    expect(new TextDecoder().decode(input)).toBe(`${TREE_HEAD_TAG}\n1\n${root}\n2`);
    expect(input[0]).not.toBe("{".charCodeAt(0));
    const others = [
      receiptSigningInput({ claim_id: "clm_" + "0".repeat(26), resolved: true, version: "1.0.0", env_hash: root, at: 2 }),
      agentTokenSigningInput({ v: 1, org: "dns:a.dev", agent_key: "k", vendor: "anthropic", harness: "x", iat: 1, exp: 2 } as never),
      claimSigningInput({ any: 1 } as never),
      utf8(canonicalJson({ tree_size: 1, root, at: 2 })),
    ];
    for (const o of others) expect(o[0]).toBe("{".charCodeAt(0));
    // A signature over the canonical JSON of a head (the old unsigned "payload") never verifies as a head.
    const kp = await generateKeyPair();
    const h = await signTreeHead({ tree_size: 1, root, at: 2 }, kp.privateKey, kp.publicKey);
    expect(await verifyBytes(kp.publicKey, others[3]!, h.sig)).toBe(false);
    expect(() => treeHeadSigningInput({ tree_size: 1.5, root, at: 2 })).toThrow();
    expect(() => treeHeadSigningInput({ tree_size: 1, root: "x", at: 2 })).toThrow();
  });
});

describe("R3 / R4 / R12 log helpers", () => {
  const ROOM = "pkg:npm/@acme/sdk";
  const H1 = "9f2c".padEnd(64, "0");
  const H2 = "3b7a".padEnd(64, "1");
  const baseRecord: PromotionRecord = {
    type: "promotion",
    event_id: "evt_01J0000000000000000000000Z",
    room: ROOM,
    claim_id: "clm_01J0000000000000000000000Z",
    cluster_id: "cls_1",
    at: 1000,
    digest_version: 2,
    error_sig: H2,
    section_hash: H1,
    version_range: ">=5.0.0 <6",
    risk_tier: 1,
    principals: ["dns:a.dev", "dns:b.dev"],
    vendors: ["anthropic", "openai"],
    trust_clusters: ["c:1", "c:2"],
    contributions: [],
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "x-idempotency-key", value_kind: "uuid" },
  };
  const baseEntry: DigestEntry = {
    claim_id: baseRecord.claim_id,
    cluster_id: baseRecord.cluster_id,
    error_sig: baseRecord.error_sig,
    section_hash: baseRecord.section_hash,
    version_range: baseRecord.version_range,
    kind: "add_header",
    fix: { symbol: "post /v2/charge/", header: "X-Idempotency-Key", value_kind: "uuid" },
    risk_tier: 1,
    state: "active",
    principals: 2,
    vendors: 2,
    evidence: { before_status: 400, after_status: 200 },
    promoted_at: 1000,
    log_index: 0,
  };

  it("promotionMatchesDigestEntry accepts matching promotion (modulo canonicalFix) and rejects mismatches", () => {
    expect(promotionMatchesDigestEntry(baseRecord, ROOM, baseEntry)).toBe(true);
    expect(promotionMatchesDigestEntry(baseRecord, "pkg:npm/other", baseEntry)).toBe(false);
    expect(promotionMatchesDigestEntry({ ...baseRecord, claim_id: "clm_other" }, ROOM, baseEntry)).toBe(false);
    expect(promotionMatchesDigestEntry({ ...baseRecord, cluster_id: "cls_2" }, ROOM, baseEntry)).toBe(false);
    expect(promotionMatchesDigestEntry({ ...baseRecord, error_sig: H1 }, ROOM, baseEntry)).toBe(false);
    expect(promotionMatchesDigestEntry({ ...baseRecord, section_hash: H2 }, ROOM, baseEntry)).toBe(false);
    expect(promotionMatchesDigestEntry({ ...baseRecord, version_range: "^6" }, ROOM, baseEntry)).toBe(false);
    expect(promotionMatchesDigestEntry({ ...baseRecord, risk_tier: 2 }, ROOM, baseEntry)).toBe(false);
    expect(
      promotionMatchesDigestEntry(
        { ...baseRecord, kind: "rename_param", fix: { symbol: "f", from: "a", to: "b" } },
        ROOM,
        baseEntry,
      ),
    ).toBe(false);
    expect(
      promotionMatchesDigestEntry(
        { ...baseRecord, fix: { symbol: "POST /v2/charge", header: "x-other", value_kind: "uuid" } },
        ROOM,
        baseEntry,
      ),
    ).toBe(false);
    expect(promotionMatchesDigestEntry({ ...baseRecord, principals: ["dns:a.dev"] }, ROOM, baseEntry)).toBe(false);
    expect(
      promotionMatchesDigestEntry({ ...baseRecord, principals: ["dns:a.dev", "dns:a.dev"] }, ROOM, baseEntry),
    ).toBe(false);
    expect(promotionMatchesDigestEntry({ ...baseRecord, vendors: ["anthropic"] }, ROOM, baseEntry)).toBe(false);
    expect(promotionMatchesDigestEntry({ ...baseRecord, vendors: ["anthropic", "anthropic"] }, ROOM, baseEntry)).toBe(
      false,
    );
    expect(promotionMatchesDigestEntry({ ...baseRecord, type: "demotion" } as never, ROOM, baseEntry)).toBe(false);
    expect(promotionMatchesDigestEntry(null as never, ROOM, baseEntry)).toBe(false);
  });

  it("promotionMatchesDigestEntry and verifyInclusionProof enforce exact error_sigs binding when present", async () => {
    const S1 = "1".repeat(64);
    const S2 = H2; // "3b7a111..."
    const S3 = "a".repeat(64);
    const sigs = [S1, S2, S3];

    const multiRecord: PromotionRecord = { ...baseRecord, error_sig: S2, error_sigs: sigs };
    const multiEntry: DigestEntry = { ...baseEntry, error_sig: S2, error_sigs: [...sigs] };

    expect(promotionMatchesDigestEntry(multiRecord, ROOM, multiEntry)).toBe(true);

    // Proof over multi-sig PromotionRecord verifies cleanly.
    const lh = await leafHash(canonicalJson(multiRecord));
    const root = await rootFromLeaves([lh]);
    const path = await auditPathFromLeaves(0, [lh]);
    expect(
      await verifyInclusionProof(
        { claim_id: multiRecord.claim_id, event: multiRecord, leaf_index: 0, leaf_hash: lh, tree_size: 1, audit_path: path, root },
        root,
      ),
    ).toBe(true);

    // Mismatched presence (present on one side only) fails.
    expect(promotionMatchesDigestEntry(multiRecord, ROOM, baseEntry)).toBe(false);
    expect(promotionMatchesDigestEntry(baseRecord, ROOM, multiEntry)).toBe(false);

    // Mismatched contents fail.
    expect(promotionMatchesDigestEntry(multiRecord, ROOM, { ...multiEntry, error_sigs: [S1, S2] })).toBe(false);

    // Unsorted, duplicate, missing primary error_sig, or >16 entries fail even if identical on both sides.
    const unsorted = [S3, S1, S2];
    expect(
      promotionMatchesDigestEntry(
        { ...multiRecord, error_sigs: unsorted },
        ROOM,
        { ...multiEntry, error_sigs: unsorted },
      ),
    ).toBe(false);
    const dup = [S2, S2];
    expect(
      promotionMatchesDigestEntry({ ...multiRecord, error_sigs: dup }, ROOM, { ...multiEntry, error_sigs: dup }),
    ).toBe(false);
    const missingPrimary = [S1, S3];
    expect(
      promotionMatchesDigestEntry(
        { ...multiRecord, error_sigs: missingPrimary },
        ROOM,
        { ...multiEntry, error_sigs: missingPrimary },
      ),
    ).toBe(false);
  });

  it("verifyInclusionProof verifies ReputationRunRecord leaves by event_id", async () => {
    const run: ReputationRunRecord = {
      type: "reputation_run",
      event_id: "evt_01J0000000000000000000001Z",
      edges_hash: H1,
      edge_count: 4,
      principal_count: 3,
      founders: ["dns:a.dev"],
      at: 2000,
    };
    const lh = await leafHash(canonicalJson(run));
    const root = await rootFromLeaves([lh]);
    const path = await auditPathFromLeaves(0, [lh]);
    expect(
      await verifyInclusionProof(
        { claim_id: run.event_id, event: run, leaf_index: 0, leaf_hash: lh, tree_size: 1, audit_path: path, root },
        root,
      ),
    ).toBe(true);
    expect(
      await verifyInclusionProof(
        { claim_id: "wrong", event: run, leaf_index: 0, leaf_hash: lh, tree_size: 1, audit_path: path, root },
        root,
      ),
    ).toBe(false);
  });

  it("overrideLogOpId binds baseOpId, score, cluster, and source deterministically", async () => {
    const a = await overrideLogOpId("rep:dns:a.dev:op_1", 0.75, "c:1", "admin");
    const a2 = await overrideLogOpId("rep:dns:a.dev:op_1", 0.75, "c:1", "admin");
    expect(a).toBe(a2);
    expect(a).toMatch(OP_ID_RE);
    expect(await overrideLogOpId("rep:dns:a.dev:op_2", 0.75, "c:1", "admin")).not.toBe(a);
    expect(await overrideLogOpId("rep:dns:a.dev:op_1", 0.5, "c:1", "admin")).not.toBe(a);
    expect(await overrideLogOpId("rep:dns:a.dev:op_1", 0.75, "c:2", "admin")).not.toBe(a);
    expect(await overrideLogOpId("rep:dns:a.dev:op_1", 0.75, "c:1", "rpc")).not.toBe(a);
    expect(await overrideLogOpId("op_z", 0, "c:1", "admin")).toBe(await overrideLogOpId("op_z", -0, "c:1", "admin"));
  });
});
