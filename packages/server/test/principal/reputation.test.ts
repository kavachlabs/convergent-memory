import { ESTABLISHED, TRUST_CLUSTER_RE } from "@cm/shared";
import { describe, expect, it } from "vitest";
import {
  computeReputation,
  edgesFromReceipts,
  groupCluster,
  singletonCluster,
  type TrustEdge,
} from "@cm/shared";

const founders = ["dns:f1.dev", "dns:f2.dev", "gh:f3"];
const honest = ["dns:h1.dev", "dns:h2.dev", "dns:h3.dev", "gh:h4", "gh:h5"];
const sybils = ["dns:s1.xyz", "dns:s2.xyz", "dns:s3.xyz", "dns:s4.xyz", "dns:s5.xyz", "dns:s6.xyz"];

function e(rater: string, ratee: string, weight = 1): TrustEdge {
  return { rater, ratee, weight };
}

/** Honest network: founders and honest orgs confirm a spread of each other's claims. */
function honestEdges(): TrustEdge[] {
  const all = [...founders, ...honest];
  const out: TrustEdge[] = [];
  all.forEach((a, i) => {
    for (const d of [1, 2, 3]) out.push(e(a, all[(i + d) % all.length]!, 1 + ((i * d) % 3)));
  });
  return out;
}

/** Sybil ring: fresh principals that only confirm each other, heavily. */
function sybilEdges(): TrustEdge[] {
  const out: TrustEdge[] = [];
  for (const a of sybils) for (const b of sybils) if (a !== b) out.push(e(a, b, 50));
  return out;
}

describe("edgesFromReceipts", () => {
  it("splits receipts across promoters, ignores self-confirmation, nets failures", () => {
    const edges = edgesFromReceipts([
      { rater: "gh:a", resolved: true, promoters: ["gh:b", "gh:c", "gh:a"] },
      { rater: "gh:a", resolved: true, promoters: ["gh:b"] },
      { rater: "gh:a", resolved: false, promoters: ["gh:c"] },
      { rater: "gh:a", resolved: true, promoters: ["gh:a"] },
    ]);
    const m = new Map(edges.map((x) => [x.rater + ">" + x.ratee, x.weight]));
    expect(m.get("gh:a>gh:b")).toBeCloseTo(1.5);
    expect(m.get("gh:a>gh:c")).toBeCloseTo(-0.5);
    expect(m.has("gh:a>gh:a")).toBe(false);
  });
});

describe("computeReputation", () => {
  it("day one: founders established, everyone else 0", () => {
    const r = computeReputation([], founders, {}, [...honest]);
    for (const f of founders) expect(r.principals.get(f)!.score).toBe(1);
    for (const h of honest) expect(r.principals.get(h)!.score).toBe(0);
    for (const [org, p] of r.principals) {
      expect(p.cluster).toBe(singletonCluster(org));
      expect(p.cluster).toMatch(TRUST_CLUSTER_RE);
    }
  });

  it("converges; scores in [0,1]; trust sums to 1; honest principals earn trust", () => {
    const r = computeReputation(honestEdges(), founders);
    expect(r.converged).toBe(true);
    expect(r.iterations).toBeLessThan(1000);
    let sum = 0;
    for (const p of r.principals.values()) {
      expect(p.score).toBeGreaterThanOrEqual(0);
      expect(p.score).toBeLessThanOrEqual(1);
      sum += p.trust;
    }
    expect(sum).toBeCloseTo(1, 9);
    expect(Math.max(...[...r.principals.values()].map((p) => p.score))).toBe(1);
    for (const h of honest) expect(r.principals.get(h)!.score).toBeGreaterThan(0.1);
    for (const f of founders) expect(r.principals.get(f)!.score).toBeGreaterThanOrEqual(ESTABLISHED);
    // Honest orgs that confirm founders stay in their own clusters.
    const clusters = new Set([...r.principals.values()].map((p) => p.cluster));
    expect(clusters.size).toBe(founders.length + honest.length);
  });

  it("is deterministic and independent of edge order", () => {
    const edges = [...honestEdges(), ...sybilEdges()];
    const a = computeReputation(edges, founders);
    const b = computeReputation([...edges].reverse(), founders);
    for (const [org, p] of a.principals) {
      expect(b.principals.get(org)!.score).toBeCloseTo(p.score, 9);
      expect(b.principals.get(org)!.cluster).toBe(p.cluster);
    }
  });

  it("a Sybil ring of fresh principals stays at 0 and gets one trust cluster", () => {
    const r = computeReputation([...honestEdges(), ...sybilEdges()], founders);
    expect(r.converged).toBe(true);
    const ringClusters = new Set(sybils.map((s) => r.principals.get(s)!.cluster));
    expect(ringClusters.size).toBe(1);
    expect([...ringClusters][0]).toBe(groupCluster(sybils));
    for (const s of sybils) expect(r.principals.get(s)!.score).toBe(0);
    // The honest graph is unaffected.
    for (const h of honest) expect(r.principals.get(h)!.cluster).toBe(singletonCluster(h));
  });

  it("a ring that sneaks in one weak honest confirmation stays tiny and still clustered", () => {
    const edges = [...honestEdges(), ...sybilEdges(), e("dns:h1.dev", sybils[0]!, 0.5)];
    const r = computeReputation(edges, founders);
    const scores = sybils.map((s) => r.principals.get(s)!.score);
    expect(Math.max(...scores)).toBeLessThan(ESTABLISHED);
    expect(new Set(sybils.map((s) => r.principals.get(s)!.cluster)).size).toBe(1);
  });

  it("a directed Sybil cycle (no mutual pairs) is also one cluster", () => {
    const cycle = sybils.map((s, i) => e(s, sybils[(i + 1) % sybils.length]!, 10));
    const r = computeReputation([...honestEdges(), ...cycle], founders);
    expect(new Set(sybils.map((s) => r.principals.get(s)!.cluster)).size).toBe(1);
    for (const s of sybils) expect(r.principals.get(s)!.score).toBe(0);
  });

  it("an honest pair that also confirms the wider graph is not merged", () => {
    const edges = [...honestEdges(), e("gh:h4", "gh:h5", 1), e("gh:h5", "gh:h4", 1)];
    const r = computeReputation(edges, founders);
    expect(r.principals.get("gh:h4")!.cluster).not.toBe(r.principals.get("gh:h5")!.cluster);
  });

  it("founders are floored at ESTABLISHED and never merged", () => {
    // Everyone pours trust into h1, so founders' relative score drops below the floor without it.
    const edges = [...founders, ...honest.slice(1)].map((a) => e(a, "dns:h1.dev", 10));
    const noFloor = computeReputation(edges, founders, { foundingFloor: 0 });
    const withFloor = computeReputation(edges, founders);
    expect(noFloor.principals.get("dns:f1.dev")!.score).toBeLessThan(ESTABLISHED);
    expect(withFloor.principals.get("dns:f1.dev")!.score).toBe(ESTABLISHED);
    expect(withFloor.principals.get("dns:h1.dev")!.score).toBe(1);
    // Two founders confirming only each other are never merged.
    const r = computeReputation([e("dns:f1.dev", "dns:f2.dev"), e("dns:f2.dev", "dns:f1.dev")], founders);
    expect(r.principals.get("dns:f1.dev")!.cluster).not.toBe(r.principals.get("dns:f2.dev")!.cluster);
  });

  it("negative net weights and self-edges are ignored", () => {
    const r = computeReputation(
      [e("dns:f1.dev", "gh:x", -5), e("gh:x", "gh:x", 100), e("dns:f1.dev", "gh:y", 1)],
      founders,
    );
    expect(r.principals.get("gh:x")!.score).toBe(0);
    expect(r.principals.get("gh:y")!.score).toBeGreaterThan(0);
  });

  it("handles empty input", () => {
    expect(computeReputation([], []).principals.size).toBe(0);
  });
});
