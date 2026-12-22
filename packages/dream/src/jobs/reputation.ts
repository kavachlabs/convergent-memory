/**
 * Nightly reputation. Builds rater -> ratee edges from receipts in the graph and hands them to the
 * injected algorithm (T3). A receipt on a claim rates every organisation that converged on that
 * claim, except the rater itself. Results are written back through the injected setReputation RPC.
 *
 * Fix round 2:
 *  - N7: per (claim, rater) only the latest receipt (largest `at`) counts, as in the room.
 *  - N1: a receipt also rates the claim's promotion candidates (co_converged edges): each gets a discounted share
 *    CANDIDATE_SHARE / |C|, ADDED to the rater's row, so counted orgs keep their full weight 1 each (EigenTrust's row
 *    normalisation still spreads the rater's trust over all its ratees). Trust only flows from trusted raters, so a
 *    candidate rated only by zero-trust orgs stays at 0; once its score reaches the counted floor it counts on later
 *    claims as a normal converged_by principal.
 *  - N5: every known org (graph Principal nodes) is passed to the algorithm, so an org absent from the edges gets an
 *    explicit result (0 unless it is a founder) and is written back; each org written is recorded as a Principal node,
 *    so a founder removed from FOUNDING_PRINCIPALS is zeroed on the next run instead of keeping its 1.0.
 *
 * Review 3, R1 (graduation): candidate-derived trust counts only once the candidate has resolved receipts, AS A
 * CANDIDATE, from trusted raters (score >= COUNTED_SCORE_FLOOR) in >= MIN_CANDIDATE_RATER_CLUSTERS distinct trust
 * clusters over >= MIN_CANDIDATE_RATED_CLAIMS distinct claims. Until then every candidate-derived edge into that org is
 * dropped, so a sole candidate confirmed by one founder receipt stays at 0 (below the floor) instead of ~0.1.
 * Raters' scores and trust clusters come from a first pass of the algorithm over the edges WITHOUT any candidate-derived
 * edge (founders are never merged, so each founder is its own cluster): trust that exists only through candidacy can
 * never vouch for another candidate's graduation. The second pass (the one written back) adds the candidate edges of
 * the graduated orgs. Without any candidate edge there is a single pass.
 *
 * The algorithm runs every night, even with zero edges (review H5): it is seeded with the founding principals
 * (FOUNDING_PRINCIPALS, applied by RoomsService.computeReputation), so on day one the founders get their bootstrap
 * scores and the "established anchor" rule can be met without any operator write.
 */

import {
  CANDIDATE_SHARE,
  COUNTED_SCORE_FLOOR,
  MIN_CANDIDATE_RATED_CLAIMS,
  MIN_CANDIDATE_RATER_CLUSTERS,
  ORG_ID_RE,
  canonicalJson,
  deriveOpId,
  leafHash,
} from "@cm/shared";
import type { LogReader } from "../events";
import { nodeIds, type GraphStore } from "../graph/types";

export interface ReputationEdge {
  rater: string;
  ratee: string;
  /** Receipts where the claim worked (candidate ratings add CANDIDATE_SHARE / |C|, so this may be fractional). */
  positive: number;
  /** Receipts where it did not. */
  negative: number;
}

export interface ReputationEntry {
  score: number;
  cluster: string;
  /** N9: the rooms server's proof that it computed this score; passed back unchanged to setReputation. */
  attest?: string;
}
export type ReputationResult = Map<string, ReputationEntry> | Record<string, ReputationEntry>;

export interface ReputationDeps {
  store: GraphStore;
  /** `principals`: every org known to the graph (N5), so absent ones get an explicit score. */
  computeReputation: (edges: ReputationEdge[], principals: string[]) => Promise<ReputationResult> | ReputationResult;
  setReputation: (org: string, score: number, cluster: string, opId: string, attest?: string) => Promise<void>;
  /** Optional transparency-log reader (N5): discovers `reputation_override` orgs so override-only orgs are zeroed. */
  log?: LogReader;
  /** Only receipts at or after this time (ms). Default: all. */
  since?: number;
  /** Day stamp (YYYY-MM-DD) folded into opIds so a rerun the same day dedupes. */
  day: string;
}

const orgOf = (principalNode: string): string => principalNode.slice("org:".length);

/** One candidate-derived rating (N1): a receipt on `claim` from `rater` rating candidate `ratee` with weight `w`. */
export interface CandidateRating {
  claim: string;
  rater: string;
  ratee: string;
  resolved: boolean;
  w: number;
}

/** A rater's standing from the first (candidate-free) pass: its score and trust cluster. */
export interface RaterStanding {
  score: number;
  cluster: string;
}

interface Ratings {
  /** Edges to counted (converged_by) orgs. */
  base: ReputationEdge[];
  /** Candidate-derived ratings, kept apart until graduation is decided. */
  candidate: CandidateRating[];
}

async function collectRatings(store: GraphStore, since: number): Promise<Ratings> {
  const base: ReputationEdge[] = [];
  const candidate: CandidateRating[] = [];
  const claims = await store.nodesByType("Claim", { includeInvalid: true });
  for (const c of claims) {
    const all = await store.edgesFrom(c.id, { type: "receipt_by", includeInvalid: true });
    if (!all.length) continue;
    // N7: the latest receipt per rater.
    const latest = new Map<string, (typeof all)[number]>();
    for (const e of all) {
      const prev = latest.get(e.dst);
      if (!prev || e.t_valid > prev.t_valid) latest.set(e.dst, e);
    }
    const receipts = [...latest.values()].filter((e) => e.t_valid >= since);
    if (!receipts.length) continue;
    const ratees = [...new Set((await store.edgesFrom(c.id, { type: "converged_by", includeInvalid: true })).map((e) => orgOf(e.dst)))];
    const counted = new Set(ratees);
    const candidates = [
      ...new Set((await store.edgesFrom(c.id, { type: "co_converged", includeInvalid: true })).map((e) => orgOf(e.dst))),
    ].filter((o) => !counted.has(o));
    for (const r of receipts) {
      const rater = orgOf(r.dst);
      const resolved = r.props.resolved === true;
      for (const ratee of ratees)
        if (ratee !== rater) base.push({ rater, ratee, positive: resolved ? 1 : 0, negative: resolved ? 0 : 1 });
      // N1: the candidates share CANDIDATE_SHARE between them (the rater itself excluded).
      const others = candidates.filter((o) => o !== rater);
      for (const cand of others) candidate.push({ claim: c.id, rater, ratee: cand, resolved, w: CANDIDATE_SHARE / others.length });
    }
  }
  return { base, candidate };
}

/** Sum ratings per (rater, ratee), sorted. */
function aggregate(base: readonly ReputationEdge[], cands: readonly CandidateRating[]): ReputationEdge[] {
  const agg = new Map<string, ReputationEdge>();
  const add = (rater: string, ratee: string, positive: number, negative: number) => {
    const k = `${rater}\u0000${ratee}`;
    const e = agg.get(k) ?? { rater, ratee, positive: 0, negative: 0 };
    e.positive += positive;
    e.negative += negative;
    agg.set(k, e);
  };
  for (const e of base) add(e.rater, e.ratee, e.positive, e.negative);
  for (const c of cands) add(c.rater, c.ratee, c.resolved ? c.w : 0, c.resolved ? 0 : c.w);
  return [...agg.values()].sort((a, b) => (a.rater + a.ratee).localeCompare(b.rater + b.ratee));
}

/**
 * R1: the candidates whose candidate-derived edges count: resolved ratings from TRUSTED raters (standing score >=
 * COUNTED_SCORE_FLOOR) in at least MIN_CANDIDATE_RATER_CLUSTERS distinct trust clusters, over at least
 * MIN_CANDIDATE_RATED_CLAIMS distinct claims. A rater without a standing is not trusted.
 */
export function graduatedCandidates(ratings: readonly CandidateRating[], raters: ReadonlyMap<string, RaterStanding>): Set<string> {
  const per = new Map<string, { clusters: Set<string>; claims: Set<string> }>();
  for (const r of ratings) {
    if (!r.resolved || !(r.w > 0)) continue;
    const st = raters.get(r.rater);
    if (!st || !Number.isFinite(st.score) || st.score < COUNTED_SCORE_FLOOR || typeof st.cluster !== "string") continue;
    let e = per.get(r.ratee);
    if (!e) per.set(r.ratee, (e = { clusters: new Set(), claims: new Set() }));
    e.clusters.add(st.cluster);
    e.claims.add(r.claim);
  }
  const out = new Set<string>();
  for (const [org, e] of per)
    if (e.clusters.size >= MIN_CANDIDATE_RATER_CLUSTERS && e.claims.size >= MIN_CANDIDATE_RATED_CLAIMS) out.add(org);
  return out;
}

/**
 * Rater -> ratee edges. Candidate-derived edges (N1) are included only for the candidates that graduated (R1) given the
 * raters' standings `raters` (default: none, so no candidate edge is included).
 */
export async function buildReputationEdges(
  store: GraphStore,
  since = 0,
  raters: ReadonlyMap<string, RaterStanding> = new Map(),
): Promise<ReputationEdge[]> {
  const { base, candidate } = await collectRatings(store, since);
  const grads = graduatedCandidates(candidate, raters);
  return aggregate(
    base,
    candidate.filter((c) => grads.has(c.ratee)),
  );
}

const LOG_SCAN_CURSOR_KEY = "log_scan_cursor";

/**
 * N5: scan new transparency-log entries from the persisted cursor and register any `reputation_override` org as a
 * Principal node, so override-only orgs absent from all edges are still passed to computeReputation and zeroed.
 */
export async function syncOverridePrincipals(store: GraphStore, log: LogReader): Promise<string[]> {
  const rawCursor = await store.getMeta?.(LOG_SCAN_CURSOR_KEY);
  const parsed = rawCursor === null || rawCursor === undefined ? 0 : Number(rawCursor);
  const cursor = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;

  let limit: number | undefined;
  if (log.head) {
    try {
      const h = await log.head();
      if (h && Number.isSafeInteger(h.tree_size) && h.tree_size >= 0) limit = h.tree_size;
    } catch {
      limit = undefined;
    }
  }

  let next = cursor;
  const discovered: string[] = [];
  try {
    for (let i = cursor; limit === undefined || i < limit; i++) {
      const entry = await log.entry(i);
      if (!entry || entry.index !== i) break;
      if (entry.event?.type === "reputation_override" && ORG_ID_RE.test(entry.event.org)) {
        const expected = typeof entry.leaf_hash === "string" ? await leafHash(canonicalJson(entry.event)).catch(() => null) : null;
        if (expected !== null && expected === entry.leaf_hash) {
          await store.upsertNode({
            id: nodeIds.principal(entry.event.org),
            type: "Principal",
            origin: "observed",
            t_valid: entry.event.at,
            props: { org: entry.event.org },
          });
          discovered.push(entry.event.org);
        }
      }
      next = i + 1;
    }
  } finally {
    if (next > cursor) await store.setMeta?.(LOG_SCAN_CURSOR_KEY, String(next));
  }
  return [...new Set(discovered)];
}

/** N5: every org the graph knows (Principal nodes, including every org a previous run wrote a score for). */
export async function knownPrincipals(store: GraphStore): Promise<string[]> {
  const nodes = await store.nodesByType("Principal", { includeInvalid: true });
  return [...new Set(nodes.map((n) => (typeof n.props.org === "string" ? n.props.org : orgOf(n.id))))].sort();
}

export interface ReputationRun {
  edges: number;
  updated: string[];
  failed: string[];
}

const entriesOf = (res: ReputationResult): Array<[string, ReputationEntry]> => (res instanceof Map ? [...res] : Object.entries(res));

export async function nightlyReputation(deps: ReputationDeps): Promise<ReputationRun> {
  if (deps.log) {
    try {
      await syncOverridePrincipals(deps.store, deps.log);
    } catch {
      // Transient log outage must not abort nightly reputation for already-known principals.
    }
  }
  const { base, candidate } = await collectRatings(deps.store, deps.since ?? 0);
  const principals = await knownPrincipals(deps.store);
  let edges = aggregate(base, []);
  let res = await deps.computeReputation(edges, principals);
  if (candidate.length > 0) {
    // R1: pass 1 (no candidate edges) gives the raters' standings; pass 2 adds the graduated candidates' edges.
    const raters = new Map<string, RaterStanding>();
    for (const [org, v] of entriesOf(res)) if (v && typeof v.score === "number") raters.set(org, { score: v.score, cluster: v.cluster });
    const grads = graduatedCandidates(candidate, raters);
    if (grads.size > 0) {
      edges = aggregate(
        base,
        candidate.filter((c) => grads.has(c.ratee)),
      );
      res = await deps.computeReputation(edges, principals);
    }
  }
  const entries = entriesOf(res);
  const run: ReputationRun = { edges: edges.length, updated: [], failed: [] };
  for (const [org, v] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!Number.isFinite(v.score) || v.score < 0 || v.score > 1) {
      run.failed.push(org);
      continue;
    }
    try {
      const opId = await deriveOpId("reputation", deps.day, org);
      if (v.attest === undefined) await deps.setReputation(org, v.score, v.cluster, opId);
      else await deps.setReputation(org, v.score, v.cluster, opId, v.attest); // N9: the server's proof it computed this
      run.updated.push(org);
      // N5: remember every org ever scored, so it is listed (and zeroed if it drops out) on later runs.
      await deps.store.upsertNode({ id: nodeIds.principal(org), type: "Principal", origin: "observed", t_valid: 0, props: { org } });
    } catch {
      run.failed.push(org);
    }
  }
  return run;
}

