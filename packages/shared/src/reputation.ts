/**
 * Reputation (spec section 7): EigenTrust-style graph score + trust-cluster assignment.
 * Pure and synchronous: the nightly dream job (T6) builds the edge list from receipts, calls
 * computeReputation, and writes each result into the principal's DO with PrincipalRPC.setReputation.
 *
 * ## Edges
 * An edge rater -> ratee says "rater's receipts confirmed claims that ratee helped promote".
 * Build them with edgesFromReceipts: a resolved receipt from org R on a claim promoted by orgs P adds
 * +1/|P \ {R}| to R -> p for every p in P other than R; a failed receipt subtracts the same amount.
 * Self-confirmation is ignored. Per pair the net weight is clamped at 0 (EigenTrust's max(s_ij, 0)).
 *
 * ## Score (EigenTrust with pre-trusted peers)
 *   c_ij = s_ij / sum_k s_ik           (rows with no positive out-weight fall back to p)
 *   t    = (1 - a) * C^T t + a * p      (p uniform over the pre-trusted/founding set, a = alpha)
 * iterated to convergence (L1 delta < epsilon). Trust only enters the graph at the founding set, so a
 * principal nobody trusted ever confirmed has t = 0 exactly: new principals carry zero weight until
 * their converged claims earn positive receipts from already-trusted principals, and a Sybil ring that
 * only confirms itself stays at 0.
 * Output scores are normalised to [0, 1] by dividing by the maximum t (so ESTABLISHED = 0.5 means
 * "at least half the trust of the most trusted principal").
 *
 * ## Bootstrap: who is "established" on day one (open question in the spec)
 * The founding set is a curated, published list of design-partner org ids (config passed by the
 * dream worker, e.g. FOUNDING_PRINCIPALS). With no edges, t = p, so every founder normalises to 1.0
 * and everyone else to 0. Founders are additionally floored at `foundingFloor` (default ESTABLISHED)
 * while listed, so they remain anchors even when an honest non-founder accumulates more trust.
 * The bootstrap ends for an org by removing it from the list; from then on it keeps only what the
 * graph gives it. Publishing the list (and every nightly score) alongside the transparency-log roots
 * makes the anchor set auditable.
 *
 * ## Trust clusters (rule)
 * Principals that only confirm each other count as one for the diversity rule. Rule:
 *  1. Consider the confirmation graph restricted to NON-founding principals, keeping edges with
 *     weight >= minEdgeWeight.
 *  2. Take its strongly connected components (Tarjan). An SCC of size >= 2 is a group of orgs that all
 *     (transitively) confirm one another.
 *  3. external = total weight of edges with exactly one endpoint in the SCC (to/from anyone, founders
 *     included); internal = weight of edges with both endpoints inside.
 *     If external / (internal + external) <= isolationMax, the SCC is "dense and isolated" and every
 *     member gets the same cluster id "g:<hash of sorted members>".
 *  4. Everyone else gets their own singleton cluster "c:<hash(org)>" (singletonCluster).
 * Founders are never merged (they are the anchor; a founder that colludes is removed from the list).
 * Known limitation: a large honest community that confirms mostly itself and rarely the founders is
 * also merged; tune isolationMax / minEdgeWeight from data.
 */

import { canonicalJson } from "./canonical";
import { ESTABLISHED } from "./constants";
import { sha256Hex } from "./ids";
import { TRUST_CLUSTER_RE } from "./identity";

export interface TrustEdge {
  /** Org id of the principal whose receipts confirm. */
  rater: string;
  /** Org id of the principal that helped promote the confirmed claim. */
  ratee: string;
  /** Positive = confirmations; negative = failures. Net per pair is clamped at 0. */
  weight: number;
}

export interface ReceiptObservation {
  /** Org that sent the receipt. */
  rater: string;
  resolved: boolean;
  /** Orgs that converged on (promoted) the claim the receipt is about. */
  promoters: readonly string[];
  /** Optional multiplier (e.g. recency decay). Default 1. */
  weight?: number;
}

export interface ReputationOptions {
  /** Teleport probability to the pre-trusted set. Default 0.15. */
  alpha?: number;
  /** L1 convergence threshold. Default 1e-10. */
  epsilon?: number;
  maxIterations?: number;
  /** Minimum founder score while listed. Default ESTABLISHED. Set 0 to disable. */
  foundingFloor?: number;
  /** Max external/(internal+external) edge-weight ratio for an SCC to be merged. Default 0.2. */
  isolationMax?: number;
  /** Edges lighter than this are ignored for clustering (not for scoring). Default 0. */
  minEdgeWeight?: number;
}

export interface PrincipalReputation {
  score: number;
  cluster: string;
  /** Raw EigenTrust value (sums to 1 over all principals). */
  trust: number;
}

export interface ReputationResult {
  principals: Map<string, PrincipalReputation>;
  iterations: number;
  converged: boolean;
}

/** Aggregate receipts into rater -> promoter edges (see module doc). */
export function edgesFromReceipts(obs: Iterable<ReceiptObservation>): TrustEdge[] {
  const acc = new Map<string, number>();
  for (const o of obs) {
    const others = [...new Set(o.promoters)].filter((p) => p !== o.rater);
    if (others.length === 0) continue;
    const w = ((o.resolved ? 1 : -1) * (o.weight ?? 1)) / others.length;
    if (!Number.isFinite(w)) continue;
    for (const p of others) {
      const k = o.rater + "\u0000" + p;
      acc.set(k, (acc.get(k) ?? 0) + w);
    }
  }
  const out: TrustEdge[] = [];
  for (const [k, weight] of acc) {
    const [rater, ratee] = k.split("\u0000") as [string, string];
    out.push({ rater, ratee, weight });
  }
  return out;
}

/** 64-bit FNV-1a, hex. Synchronous so cluster ids can be computed anywhere. Not a security primitive. */
function fnv1a64(s: string): string {
  let h = 0xcbf29ce484222325n;
  const bytes = new TextEncoder().encode(s);
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

/** Default trust cluster of a principal that is not part of any merged group. Matches TRUST_CLUSTER_RE. */
export function singletonCluster(org: string): string {
  return "c:" + fnv1a64(org);
}

/** Cluster id for a merged group: order-independent. */
export function groupCluster(members: Iterable<string>): string {
  return "g:" + fnv1a64([...members].sort().join("\n"));
}

/**
 * Compute scores and trust clusters for every principal that appears in `edges`, `preTrusted` or
 * `principals` (pass all known orgs so isolated ones get an explicit 0 / singleton).
 * If `preTrusted` is empty, p is uniform over everyone (classic EigenTrust) — do not do that in
 * production, it hands Sybils a share of the teleport mass.
 */
export function computeReputation(
  edges: readonly TrustEdge[],
  preTrusted: readonly string[],
  opts: ReputationOptions = {},
  principals: readonly string[] = [],
): ReputationResult {
  const alpha = opts.alpha ?? 0.15;
  const epsilon = opts.epsilon ?? 1e-10;
  const maxIterations = opts.maxIterations ?? 1000;
  const floor = opts.foundingFloor ?? ESTABLISHED;
  const isolationMax = opts.isolationMax ?? 0.2;
  const minEdgeWeight = opts.minEdgeWeight ?? 0;

  // Index nodes.
  const ids: string[] = [];
  const index = new Map<string, number>();
  const node = (o: string): number => {
    let i = index.get(o);
    if (i === undefined) {
      i = ids.length;
      ids.push(o);
      index.set(o, i);
    }
    return i;
  };
  for (const o of principals) node(o);
  for (const o of preTrusted) node(o);

  // Aggregate net weights per pair; drop self-edges and non-finite weights.
  const net = new Map<number, Map<number, number>>();
  for (const e of edges) {
    if (e.rater === e.ratee || !Number.isFinite(e.weight)) continue;
    const i = node(e.rater);
    const j = node(e.ratee);
    let row = net.get(i);
    if (!row) net.set(i, (row = new Map()));
    row.set(j, (row.get(j) ?? 0) + e.weight);
  }
  const n = ids.length;
  const result: ReputationResult = { principals: new Map(), iterations: 0, converged: true };
  if (n === 0) return result;

  // Positive local trust, row-normalised.
  const rows: { j: number; c: number }[][] = Array.from({ length: n }, () => []);
  const outW: number[][] = Array.from({ length: n }, () => []); // for clustering (positive weights)
  for (const [i, row] of net) {
    let sum = 0;
    for (const w of row.values()) if (w > 0) sum += w;
    if (sum <= 0) continue;
    for (const [j, w] of row) if (w > 0) rows[i]!.push({ j, c: w / sum });
  }

  // Pre-trusted distribution.
  const founders = new Set(preTrusted.map((o) => index.get(o)!));
  const p = new Float64Array(n);
  if (founders.size > 0) for (const f of founders) p[f] = 1 / founders.size;
  else p.fill(1 / n);

  // Power iteration.
  let t = Float64Array.from(p);
  let converged = false;
  let it = 0;
  while (it < maxIterations) {
    it++;
    const next = new Float64Array(n);
    let dangling = 0;
    for (let i = 0; i < n; i++) {
      const ti = t[i]!;
      if (ti === 0) continue;
      const r = rows[i]!;
      if (r.length === 0) dangling += ti;
      else for (const { j, c } of r) next[j]! += (1 - alpha) * ti * c;
    }
    let delta = 0;
    for (let i = 0; i < n; i++) {
      next[i] = next[i]! + (1 - alpha) * dangling * p[i]! + alpha * p[i]!;
      delta += Math.abs(next[i]! - t[i]!);
    }
    t = next;
    if (delta < epsilon) {
      converged = true;
      break;
    }
  }
  result.iterations = it;
  result.converged = converged;

  let max = 0;
  for (let i = 0; i < n; i++) max = Math.max(max, t[i]!);

  // Clustering over non-founders.
  const clusterOf = new Array<string | null>(n).fill(null);
  for (const [i, row] of net) for (const [j, w] of row) if (w > 0 && w >= minEdgeWeight) outW[i]!.push(j);
  const weightOf = (i: number, j: number): number => {
    const w = net.get(i)?.get(j) ?? 0;
    return w > 0 && w >= minEdgeWeight ? w : 0;
  };
  for (const scc of tarjan(n, (i) => (founders.has(i) ? [] : outW[i]!.filter((j) => !founders.has(j))))) {
    if (scc.length < 2 || scc.some((i) => founders.has(i))) continue;
    const inside = new Set(scc);
    let internal = 0;
    let external = 0;
    for (const [i, row] of net) {
      for (const j of row.keys()) {
        const w = weightOf(i, j);
        if (w === 0) continue;
        const a = inside.has(i);
        const b = inside.has(j);
        if (a && b) internal += w;
        else if (a || b) external += w;
      }
    }
    if (internal > 0 && external / (internal + external) <= isolationMax) {
      const id = groupCluster(scc.map((i) => ids[i]!));
      for (const i of scc) clusterOf[i] = id;
    }
  }

  for (let i = 0; i < n; i++) {
    let score = max > 0 ? t[i]! / max : 0;
    if (founders.has(i) && preTrusted.length > 0) score = Math.max(score, floor);
    score = Math.min(1, Math.max(0, score));
    const cluster = clusterOf[i] ?? singletonCluster(ids[i]!);
    if (!TRUST_CLUSTER_RE.test(cluster)) throw new Error("reputation: bad cluster id");
    result.principals.set(ids[i]!, { score, cluster, trust: t[i]! });
  }
  return result;
}

/** Iterative Tarjan SCC. */
function tarjan(n: number, succ: (i: number) => number[]): number[][] {
  const idx = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const out: number[][] = [];
  let counter = 0;
  for (let root = 0; root < n; root++) {
    if (idx[root] !== -1) continue;
    const work: { v: number; s: number[]; k: number }[] = [{ v: root, s: succ(root), k: 0 }];
    idx[root] = low[root] = counter++;
    stack.push(root);
    onStack[root] = 1;
    while (work.length) {
      const top = work[work.length - 1]!;
      if (top.k < top.s.length) {
        const w = top.s[top.k++]!;
        if (idx[w] === -1) {
          idx[w] = low[w] = counter++;
          stack.push(w);
          onStack[w] = 1;
          work.push({ v: w, s: succ(w), k: 0 });
        } else if (onStack[w]) low[top.v] = Math.min(low[top.v]!, idx[w]!);
      } else {
        work.pop();
        if (work.length) {
          const parent = work[work.length - 1]!.v;
          low[parent] = Math.min(low[parent]!, low[top.v]!);
        }
        if (low[top.v] === idx[top.v]) {
          const comp: number[] = [];
          let w: number;
          do {
            w = stack.pop()!;
            onStack[w] = 0;
            comp.push(w);
          } while (w !== top.v);
          out.push(comp);
        }
      }
    }
  }
  return out;
}

/** Per-pair confirmation counts (as the dream worker aggregates them from the graph store). */
export interface TrustEdgeCounts {
  rater: string;
  ratee: string;
  /** Receipts from `rater` where a claim `ratee` helped promote worked. */
  positive: number;
  /** Receipts where it did not. */
  negative: number;
}

/** Counts -> TrustEdges (net weight positive - negative; computeReputation clamps net at 0 per pair). */
export function trustEdgesFromCounts(counts: Iterable<TrustEdgeCounts>): TrustEdge[] {
  const out: TrustEdge[] = [];
  for (const c of counts) {
    const w = c.positive - c.negative;
    if (!Number.isFinite(w) || c.rater === c.ratee) continue;
    out.push({ rater: c.rater, ratee: c.ratee, weight: w });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Promotion candidates (review N1): how non-founder orgs earn reputation
// ---------------------------------------------------------------------------------------------
//
// At promotion the Room DO records, PRIVATELY, every org that is live (agentStatus) but not counted (score below the
// floor) and staged a successful claim in the promoted cluster before promotion: a "candidate". Candidates are never
// served or counted (not in principals, k, vendors, trust clusters or contributions); the promotion event carries only
// a salted commitment to the list. The room forwards the list to the dream worker (POST /candidates), which adds
// co_converged edges (Claim -> Principal). A receipt on the claim then rates the counted orgs exactly as before and the
// candidates with a separate, discounted share CANDIDATE_SHARE / |C|. EigenTrust only moves trust from trusted
// raters, so receipts from Sybils lift nobody. A candidate whose score reaches COUNTED_SCORE_FLOOR counts on later
// claims as a normal converged_by principal.
//
// Review 3 (R1) hardening: one candidate per registrable domain (independenceKey), no candidates when uncounted orgs
// spray more than MAX_UNCOUNTED_CLUSTER_KEYS keys for the error_sig, none for CANDIDATE_EXCLUDED_KINDS or for a key
// staged after its first promotion; and candidate-derived trust counts only after graduation (2 trusted trust clusters
// x 2 claims, MIN_CANDIDATE_RATER_CLUSTERS / MIN_CANDIDATE_RATED_CLAIMS).

/** beta: total weight one receipt gives the candidates of a claim, split evenly (counted orgs keep weight 1 each). */
export const CANDIDATE_SHARE = 0.5;
/** Most candidates recorded per promoted claim (earliest staged first). */
export const MAX_PROMOTION_CANDIDATES = 16;
/**
 * An org that staged more than this many distinct clusterKeys (competing fixes) for the promoted claim's error_sig in
 * the room is not a candidate (lottery tickets: spraying guesses for one error must not earn reputation).
 */
export const MAX_CANDIDATE_CLUSTER_KEYS = 2;
/**
 * R1, lottery rule per error_sig: when the UNCOUNTED orgs of the room (reputation below COUNTED_SCORE_FLOOR, together)
 * staged more than this many distinct clusterKeys for the promoted claim's error_sig, the promotion records NO
 * candidates at all. MAX_CANDIDATE_CLUSTER_KEYS bounds one org's guesses; this bounds the guesses of many orgs (a
 * Sybil set staging one guess each). The promoted key itself is one of them, so 3 leaves room for two honest
 * alternatives before candidacy is switched off for the error.
 */
export const MAX_UNCOUNTED_CLUSTER_KEYS = 3;
/**
 * R1: fix kinds never eligible for candidacy. Their fix space is small and enumerable (a `min_version` names a package
 * or runtime the room already fixes, plus a version), so guessing the eventual fix is cheap.
 */
export const CANDIDATE_EXCLUDED_KINDS: readonly string[] = ["min_version"];
/**
 * R1, graduation (dream jobs/reputation.ts): an org's candidate-derived edges (co_converged ratings) are kept only once
 * it has resolved receipts, as a candidate, from TRUSTED raters (score >= COUNTED_SCORE_FLOOR) in at least
 * MIN_CANDIDATE_RATER_CLUSTERS distinct trust clusters AND on at least MIN_CANDIDATE_RATED_CLAIMS distinct claims.
 * Until then all of its candidate-derived incoming edges are dropped, so it stays at 0.
 */
export const MIN_CANDIDATE_RATER_CLUSTERS = 2;
export const MIN_CANDIDATE_RATED_CLAIMS = 2;

/**
 * Commitment logged with every promotion: hex SHA-256 of canonicalJson({ salt, pairs }) where pairs are the sorted
 * [org, claim_hash] of the candidates. The salt stays private (room + dream), so the log reveals neither who nor how
 * many; an auditor handed salt and list can recompute it.
 */
export function candidatesCommitment(salt: string, candidates: readonly { org: string; claim_hash: string }[]): Promise<string> {
  const pairs = candidates
    .map((c) => [c.org, c.claim_hash] as [string, string])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return sha256Hex(canonicalJson({ salt, pairs }));
}
