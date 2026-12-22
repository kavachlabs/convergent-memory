/**
 * Room policy: pure functions for the promotion check (section 6 "Promotion check") and receipt
 * aggregation / demotion (section 6 "Receipts and demotion"). No I/O here, so it is unit-testable and the
 * Room DO only feeds it rows and reputations.
 */

import {
  compareVersions,
  formatVersion,
  independenceKey,
  independentCount,
  isValidRange,
  parseRange,
  type Interval,
  CONTEST_FAILURE_RATIO,
  COUNTED_SCORE_FLOOR,
  CONTEST_FAILURE_WEIGHT,
  ESTABLISHED,
  K,
  MAX_ERROR_SIGS,
  MIN_TRUST_CLUSTERS,
  MIN_VENDORS,
  STALE_FAILURE_WEIGHT,
  TRUST_CLUSTER_RE,
  isSuccessfulEvidence,
  satisfies,
  type Evidence,
  type PromotedState,
  type Reputation,
  type RiskTier,
} from "@cm/shared";

/** One staged row of a cluster, as the policy needs it. */
export interface Member {
  claim_id: string;
  principal: string;
  model_vendor: string;
  harness: string;
  agent_key: string;
  sig: string;
  evidence: Evidence;
  section_hash: string;
  version_range: string;
  source_ref: string | null;
  created_at: number;
  error_sig?: string;
}

export interface ClusterPolicyInput {
  risk_tier: RiskTier;
  sandbox_passed: boolean;
  /** checkFixForRoom(kind, fix, room) passed for the cluster's canonical fix (H6). False never promotes. */
  fix_allowed: boolean;
}

/**
 * Smallest reputation score at which a principal counts toward k, vendor diversity and trust-cluster diversity (H1).
 * The spec says "new principals carry zero weight"; a small positive floor (rather than `> 0`) also ignores the dust
 * trust that graph scoring can leave on principals that barely touch the trusted graph.
 *
 * Unscored principals (score below the floor, or no valid reputation) count as NO trust cluster at all, rather than
 * sharing one "unestablished" cluster: a principal that cannot count toward k must not be able to satisfy the
 * diversity rule either, otherwise one anchor plus any number of fresh domains still gets "two clusters".
 */
export { COUNTED_SCORE_FLOOR };

/** True when `r` is a valid reputation at or above COUNTED_SCORE_FLOOR. Missing / malformed fails closed. */
export function isCountedReputation(r: unknown): r is Reputation {
  return validReputation(r) && r.score >= COUNTED_SCORE_FLOOR;
}

/** Checks that need no RPC. Only clusters passing these trigger reputation lookups. */
export interface CheapCheck {
  ok: boolean;
  /** Sorted distinct organisations (each counts once, however many agents it runs). */
  orgs: string[];
  /**
   * R1: distinct independence keys among `orgs` (independenceKey: registrable domain for dns orgs). This, not
   * orgs.length, is compared with k: sibling subdomains of one registrable domain count once.
   */
  independent: number;
  /** Sorted distinct model vendors, one vote per org (orgVendors). */
  vendors: string[];
  success: boolean;
}

const distinctSorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

/**
 * Members that count toward a cluster: those whose own evidence shows the fix worked (rule 5). A staged
 * claim with unsuccessful evidence is excluded entirely (decision 8a): it never counts toward k, vendors
 * or trust clusters, and it never vetoes the cluster either.
 */
export function countedMembers(members: readonly Member[]): Member[] {
  return members.filter((m) => isSuccessfulEvidence(m.evidence));
}

/**
 * Vendor diversity across organisations (M1). Each organisation casts ONE vendor vote: the vendor of its earliest
 * counted claim (the same claim earliestPerOrg picks and the promotion event records as its contribution). Distinct
 * vendors are counted over those votes, so the >= 2 vendors must come from >= 2 distinct orgs: one org running agents
 * under several self-declared vendors adds nothing, and an auditor can re-check the rule from `contributions` alone.
 */
export function orgVendors(members: readonly Member[]): string[] {
  return distinctSorted(earliestPerOrg(members).map((m) => m.model_vendor));
}

export function cheapChecks(c: ClusterPolicyInput, allMembers: readonly Member[]): CheapCheck {
  const members = countedMembers(allMembers);
  const orgs = distinctSorted(members.map((m) => m.principal));
  const independent = independentCount(orgs);
  const vendors = orgVendors(members);
  const success = members.length > 0;
  const k = K[c.risk_tier];
  const ok =
    c.risk_tier < 3 &&
    c.fix_allowed &&
    Number.isFinite(k) &&
    independent >= k &&
    vendors.length >= MIN_VENDORS &&
    success &&
    (c.risk_tier === 1 || c.sandbox_passed);
  return { ok, orgs, independent, vendors, success };
}

export interface Readiness extends CheapCheck {
  ready: boolean;
  /** Sorted distinct trust clusters of the COUNTED orgs. */
  trust_clusters: string[];
  anchored: boolean;
  /** Counted orgs that are established (score >= ESTABLISHED). */
  anchors: string[];
  /** Successful-evidence members of counted orgs, in input order. Representatives and contributions use only these. */
  members: Member[];
}

/** A reputation the room is willing to use. Anything malformed fails closed. */
export function validReputation(r: unknown): r is Reputation {
  if (typeof r !== "object" || r === null) return false;
  const o = r as Record<string, unknown>;
  return (
    typeof o.score === "number" &&
    Number.isFinite(o.score) &&
    o.score >= 0 &&
    o.score <= 1 &&
    typeof o.cluster === "string" &&
    TRUST_CLUSTER_RE.test(o.cluster)
  );
}

/**
 * readyToPromote, section 6 with the review fixes:
 *   - only COUNTED orgs (valid reputation >= COUNTED_SCORE_FLOOR, H1) count toward k, vendors and trust clusters;
 *     an org whose lookup failed or returned malformed data is simply not counted (fail closed);
 *   - tier < 3, counted INDEPENDENT orgs >= K[tier] (R1: orgs sharing a registrable domain count once, independenceKey), >= 2 vendors with one vote per counted org (orgVendors, M1),
 *     >= 2 trust clusters among counted orgs, >= 1 established counted org, the fix is allowed in the room (H6),
 *     tier 2 needs sandbox_passed; all over members with successful evidence only (countedMembers).
 * `orgs` / `vendors` in the result are the counted ones (what the promotion event records).
 */
export function readyToPromote(
  c: ClusterPolicyInput,
  members: readonly Member[],
  reps: ReadonlyMap<string, Reputation>,
): Readiness {
  const cheap = cheapChecks(c, members);
  const counted = new Set(cheap.orgs.filter((o) => isCountedReputation(reps.get(o))));
  const cm = countedMembers(members).filter((m) => counted.has(m.principal));
  const orgs = [...counted].sort();
  const independent = independentCount(orgs);
  const vendors = orgVendors(cm);
  const trust_clusters = distinctSorted(orgs.map((o) => reps.get(o)!.cluster));
  const anchors = orgs.filter((o) => reps.get(o)!.score >= ESTABLISHED);
  const anchored = anchors.length > 0;
  const k = K[c.risk_tier];
  const ready =
    cheap.ok &&
    independent >= k &&
    vendors.length >= MIN_VENDORS &&
    trust_clusters.length >= MIN_TRUST_CLUSTERS &&
    anchored;
  return { ...cheap, orgs, independent, vendors, trust_clusters, anchored, anchors, members: cm, ready };
}

/** Representative (served) fields of a cluster about to promote. */
export interface Representatives {
  section_hash: string;
  version_range: string;
  evidence: Evidence;
  source_ref: string | undefined;
  error_sig?: string;
  error_sigs?: string[];
}

/**
 * Deterministic primary `error_sig` and sorted deduplicated `error_sigs` (capped to MAX_ERROR_SIGS = 16)
 * over one member per independent counted org. Majority `error_sig` wins; ties break lexicographically so
 * 3 distinct toolchain `error_sig`s pick the sorted first signature deterministically independent of arrival order,
 * and `error_sigs` is always sorted, unique, length 1..16, and contains `error_sig`.
 */
export function representativeErrorSigs(
  per: readonly Member[],
): { error_sig: string; error_sigs: string[] } | undefined {
  const counts = new Map<string, number>();
  for (const m of per) {
    if (typeof m.error_sig !== "string" || m.error_sig.length === 0) continue;
    counts.set(m.error_sig, (counts.get(m.error_sig) ?? 0) + 1);
  }
  if (counts.size === 0) return undefined;
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, MAX_ERROR_SIGS)
    .map(([sig]) => sig);
  const error_sig = ranked[0]!;
  const error_sigs = [...ranked].sort();
  return { error_sig, error_sigs };
}

const byCreated = (a: Member, b: Member): number =>
  a.created_at - b.created_at || (a.claim_id < b.claim_id ? -1 : a.claim_id > b.claim_id ? 1 : 0);

/**
 * Served fields, computed over ONE claim per counted org (its earliest), never over raw rows (H3): an org cannot
 * outvote others by staging copies, and an uncounted org has no say at all.
 *  - version_range: the versions that at least k counted orgs cover (k-of-n coverage, N8; coverRanges). Served only
 *    where k counted orgs observed the fix, so one org (even a dust-score one) can neither pin the range to a single
 *    version nor empty it. With exactly k counted orgs this is their intersection.
 *  - section_hash: reported by at least k counted orgs, or else by an established (anchor) org; among candidates the
 *    best supported wins (ties: earliest).
 *  - evidence: most common before/after pair; source_ref: representativeSourceRef (needs two orgs).
 * R1: "org" above means independent org: one claim per registrable domain (earliestPerIndependentOrg).
 * Null when no acceptable value exists (no version covered by k counted orgs, no supported section): the cluster does
 * not promote, and the Room DO closes it so new claims seed a fresh cluster (N8).
 */
export function representatives(ready: Pick<Readiness, "members" | "anchors">, k: number): Representatives | null {
  const per = earliestPerIndependentOrg(ready.members);
  if (per.length === 0) return null;
  const anchors = new Set(ready.anchors);
  const support = new Map<string, number>();
  for (const m of per) support.set(m.section_hash, (support.get(m.section_hash) ?? 0) + 1);
  let section: string | undefined;
  let best = 0;
  for (const m of per) {
    const n = support.get(m.section_hash)!;
    const eligible = n >= k || per.some((x) => anchors.has(x.principal) && x.section_hash === m.section_hash);
    if (eligible && n > best) {
      section = m.section_hash;
      best = n;
    }
  }
  if (section === undefined) return null;
  // N8: k-of-n coverage, not the intersection of every counted org: one low-reputation org cannot pin the range.
  const versionRange = coverRanges(
    per.map((m) => m.version_range),
    k,
  );
  if (versionRange === null) return null;
  const evidence = mode(
    per.map((m) => m.evidence),
    (e) => `${e.before_status}:${e.after_status}:${e.before_exit_code ?? ""}:${e.after_exit_code ?? ""}`,
  )!;
  const sigs = representativeErrorSigs(per);
  return {
    section_hash: section,
    version_range: versionRange,
    evidence,
    source_ref: representativeSourceRef(per),
    ...(sigs ? sigs : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Range intersection (continuous-interval semantics, as rangesOverlap)
// ---------------------------------------------------------------------------------------------

type Bound = NonNullable<Interval["lo"]>;
interface Iv {
  lo: Bound | null;
  hi: Bound | null;
}
/** Cap on the number of disjoint intervals carried through an intersection of `||` ranges. */
const MAX_INTERSECTION_SETS = 8;

function ivIntersect(a: Iv, b: Iv): Iv {
  let lo = a.lo;
  if (b.lo) {
    const c = lo ? compareVersions(b.lo.v, lo.v) : 1;
    if (!lo || c > 0 || (c === 0 && !b.lo.inclusive)) lo = b.lo;
  }
  let hi = a.hi;
  if (b.hi) {
    const c = hi ? compareVersions(b.hi.v, hi.v) : -1;
    if (!hi || c < 0 || (c === 0 && !b.hi.inclusive)) hi = b.hi;
  }
  return { lo, hi };
}

function ivEmpty(i: Iv): boolean {
  if (!i.lo || !i.hi) return false;
  const c = compareVersions(i.lo.v, i.hi.v);
  return c > 0 || (c === 0 && !(i.lo.inclusive && i.hi.inclusive));
}

function ivFormat(i: Iv): string {
  if (i.lo && i.hi && i.lo.inclusive && i.hi.inclusive && compareVersions(i.lo.v, i.hi.v) === 0) return formatVersion(i.lo.v);
  const parts: string[] = [];
  if (i.lo) parts.push((i.lo.inclusive ? ">=" : ">") + formatVersion(i.lo.v));
  if (i.hi) parts.push((i.hi.inclusive ? "<=" : "<") + formatVersion(i.hi.v));
  return parts.length ? parts.join(" ") : "*";
}

/**
 * Intersection of semver ranges (parsed with the shared semver subset), rendered in normalizeRange's canonical form.
 * Null when any range is invalid, the intersection is empty, or the result would not be a valid range string
 * (too long). Prerelease allowances of the inputs are dropped (the served range is never wider than any input).
 */
export function intersectRanges(ranges: readonly string[]): string | null {
  if (ranges.length === 0) return null;
  let acc: Iv[] | null = null;
  for (const r of ranges) {
    const parsed = parseRange(r);
    if (!parsed) return null;
    const sets = parsed.sets.map((x) => ({ lo: x.lo, hi: x.hi })).filter((x) => !ivEmpty(x));
    if (acc === null) acc = sets;
    else {
      const next: Iv[] = [];
      for (const a of acc) for (const b of sets) {
        const i = ivIntersect(a, b);
        if (!ivEmpty(i)) next.push(i);
      }
      acc = next;
    }
    if (acc.length === 0 || acc.length > MAX_INTERSECTION_SETS) return null;
  }
  const out = [...new Set(acc!.map(ivFormat))].join(" || ");
  return isValidRange(out) ? out : null;
}

type SemV = Bound["v"];
/** One elementary piece of the version line between consecutive range endpoints: a single point or an open gap. */
type Piece = { point: SemV } | { a: SemV | null; b: SemV | null };

function ivContains(i: Iv, p: Piece): boolean {
  if ("point" in p) {
    const lo = !i.lo || compareVersions(i.lo.v, p.point) < 0 || (compareVersions(i.lo.v, p.point) === 0 && i.lo.inclusive);
    const hi = !i.hi || compareVersions(p.point, i.hi.v) < 0 || (compareVersions(p.point, i.hi.v) === 0 && i.hi.inclusive);
    return lo && hi;
  }
  // Every interval endpoint is a piece boundary, so an open gap lies wholly inside or wholly outside an interval.
  const lo = !i.lo || (p.a !== null && compareVersions(i.lo.v, p.a) <= 0);
  const hi = !i.hi || (p.b !== null && compareVersions(i.hi.v, p.b) >= 0);
  return lo && hi;
}

function isPointSets(sets: readonly Iv[]): boolean {
  if (sets.length !== 1) return false;
  const s = sets[0]!;
  return !!s.lo && !!s.hi && s.lo.inclusive && s.hi.inclusive && compareVersions(s.lo.v, s.hi.v) === 0;
}

function computeCover(parsed: readonly Iv[][], k: number): string | null {
  if (!Number.isInteger(k) || k < 1 || parsed.length < k) return null;
  const pts: SemV[] = [];
  for (const sets of parsed) for (const s of sets) for (const b of [s.lo, s.hi]) if (b) pts.push(b.v);
  pts.sort(compareVersions);
  const uniq = pts.filter((v, i) => i === 0 || compareVersions(pts[i - 1]!, v) !== 0);
  const pieces: Piece[] = [];
  for (let i = 0; i <= uniq.length; i++) {
    pieces.push({ a: i === 0 ? null : uniq[i - 1]!, b: i === uniq.length ? null : uniq[i]! });
    if (i < uniq.length) pieces.push({ point: uniq[i]! });
  }
  const covered = pieces.map((p) => parsed.filter((sets) => sets.some((s) => ivContains(s, p))).length >= k);
  const out: Iv[] = [];
  let start = -1;
  for (let i = 0; i <= pieces.length; i++) {
    if (i < pieces.length && covered[i]) {
      if (start < 0) start = i;
      continue;
    }
    if (start < 0) continue;
    const first = pieces[start]!;
    const last = pieces[i - 1]!;
    out.push({
      lo: "point" in first ? { v: first.point, inclusive: true } : first.a ? { v: first.a, inclusive: false } : null,
      hi: "point" in last ? { v: last.point, inclusive: true } : last.b ? { v: last.b, inclusive: false } : null,
    });
    start = -1;
  }
  if (out.length === 0 || out.length > MAX_INTERSECTION_SETS) return null;
  const s = out.map(ivFormat).join(" || ");
  return isValidRange(s) ? s : null;
}

/**
 * k-of-n coverage (N8 + R6): the versions contained in at least `k` of `ranges` (each a `||` union), rendered in
 * normalizeRange's canonical form, under the same continuous-interval semantics as intersectRanges.
 * R6: when n === k (k >= 2) and all inputs have a non-empty intersection, a single point-version pin (e.g. "5.0.0")
 * cannot collapse the wider consensus of the remaining k - 1 ranges.
 */
export function coverRanges(ranges: readonly string[], k: number): string | null {
  if (!Number.isInteger(k) || k < 1 || ranges.length < k) return null;
  const parsed: Iv[][] = [];
  for (const r of ranges) {
    const p = parseRange(r);
    if (!p) return null;
    parsed.push(p.sets.map((x) => ({ lo: x.lo, hi: x.hi })).filter((x) => !ivEmpty(x)));
  }
  const base = computeCover(parsed, k);
  if (ranges.length === k && k >= 2 && base !== null) {
    const baseParsed = parseRange(base);
    const baseSets = baseParsed?.sets.map((x) => ({ lo: x.lo, hi: x.hi })).filter((x) => !ivEmpty(x));
    if (baseSets && isPointSets(baseSets)) {
      const pointIndices = parsed.map((sets, idx) => (isPointSets(sets) ? idx : -1)).filter((idx) => idx >= 0);
      if (pointIndices.length === 1) {
        const rest = parsed.filter((_, idx) => idx !== pointIndices[0]);
        const wider = computeCover(rest, k - 1);
        if (wider !== null) {
          const widerSets = parseRange(wider)?.sets.map((x) => ({ lo: x.lo, hi: x.hi })).filter((x) => !ivEmpty(x));
          if (widerSets && !isPointSets(widerSets)) return wider;
        }
      }
    }
  }
  return base;
}

/**
 * Most common value; ties go to the value seen first in `xs` (callers pass members ordered by
 * created_at, claim_id, so the choice is deterministic).
 */
export function mode<T>(xs: readonly T[], key: (x: T) => string = (x) => String(x)): T | undefined {
  const counts = new Map<string, { n: number; first: number; v: T }>();
  xs.forEach((x, i) => {
    const k = key(x);
    const e = counts.get(k);
    if (e) e.n++;
    else counts.set(k, { n: 1, first: i, v: x });
  });
  let best: { n: number; first: number; v: T } | undefined;
  for (const e of counts.values()) if (!best || e.n > best.n || (e.n === best.n && e.first < best.first)) best = e;
  return best?.v;
}

/**
 * One claim per organisation: its earliest (input order: created_at, claim_id). This is the org's counted claim:
 * its vendor vote, its representative fields, and its contribution in the promotion event (M1: contributions list
 * every counted member).
 */
export function earliestPerOrg(members: readonly Member[]): Member[] {
  const seen = new Map<string, Member>();
  for (const m of members) if (!seen.has(m.principal)) seen.set(m.principal, m);
  return [...seen.values()].sort((a, b) => (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0));
}

/**
 * R1: one claim per independence key (independenceKey): of each org's earliest claim (earliestPerOrg), the earliest
 * among orgs sharing a registrable domain. Ordered by created_at, claim_id. Sibling subdomains of one domain cast one
 * vote for section, version coverage, evidence and source_ref.
 */
export function earliestPerIndependentOrg(members: readonly Member[]): Member[] {
  const seen = new Map<string, Member>();
  for (const m of earliestPerOrg(members).sort(byCreated)) {
    const key = independenceKey(m.principal);
    if (!seen.has(key)) seen.set(key, m);
  }
  return [...seen.values()];
}

/**
 * source_ref is served only when at least two distinct organisations supplied the same value
 * (so one org cannot attach a misleading reference to a converged fix).
 */
export function representativeSourceRef(members: readonly Member[]): string | undefined {
  const orgsByRef = new Map<string, Set<string>>();
  const order: string[] = [];
  for (const m of members) {
    if (m.source_ref === null) continue;
    let s = orgsByRef.get(m.source_ref);
    if (!s) {
      s = new Set();
      orgsByRef.set(m.source_ref, s);
      order.push(m.source_ref);
    }
    s.add(m.principal);
  }
  let best: string | undefined;
  let bestN = 1;
  for (const ref of order) {
    const n = orgsByRef.get(ref)!.size;
    if (n > bestN) {
      best = ref;
      bestN = n;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------------------------

export interface StoredReceipt {
  principal: string;
  resolved: boolean;
  version: string;
  env_hash: string;
  weight: number;
  at: number;
}

export interface ReceiptAggregate {
  /** Reputation-weighted failures that count against the claim. */
  failure: number;
  /** Reputation-weighted receipts that count (each org once). */
  total: number;
  /** Environments whose weighted successes excuse failures in that same environment (see aggregateReceipts). */
  success_envs: string[];
}

/** A success environment must be backed by at least this many distinct orgs (with weight > 0) to excuse failures. */
export const MIN_SUCCESS_ENV_ORGS = 2;
/** ... and by at least this much summed weight (each org at most 1). */
export const MIN_SUCCESS_ENV_WEIGHT = 1.0;

const clampWeight = (w: number): number => (Number.isFinite(w) ? Math.max(0, Math.min(1, w)) : 0);

/**
 * Scope rules (section 6 "Receipts and demotion", with the H2 fix):
 *  - version scope: the receipt's version must satisfy the claim's version_range; others are ignored.
 *  - per (org, env_hash) only the org's latest receipt counts.
 *  - environment scope: a failure in environment E counts UNLESS E itself is a qualified success environment whose
 *    weighted successes outweigh E's weighted failures. Qualified = successes from >= MIN_SUCCESS_ENV_ORGS distinct
 *    orgs with summed weight >= MIN_SUCCESS_ENV_WEIGHT. A success in environment A never excuses a failure in B.
 *    Why: the digest is NOT filtered by environment (clients filter by section, version and error only), so a claim
 *    that works in A but fails in B is served to B as well; environment scoping may therefore only discount a failure
 *    where the same environment has stronger evidence that the claim works, i.e. the failure is likely local noise.
 *    Requiring two orgs and a minimum weight stops one low-weight receipt from a made-up env_hash from blocking
 *    demotion (it only ever excuses failures in its own, made-up, environment).
 *  - independence: each organisation counts ONCE per claim, with weight <= 1: its latest receipt among those that
 *    count (ties: the failure). Counting once per (org, env) would let one org multiply its weight by reporting from
 *    many environments (false-receipt-flood drill).
 * Weights are the senders' CURRENT reputation, supplied by the caller at evaluation time (L6).
 */
export function aggregateReceipts(versionRange: string, receipts: readonly StoredReceipt[]): ReceiptAggregate {
  const latest = new Map<string, StoredReceipt>();
  for (const r of receipts) {
    if (!satisfies(r.version, versionRange)) continue;
    const k = r.principal + "|" + r.env_hash;
    const prev = latest.get(k);
    if (!prev || r.at >= prev.at) latest.set(k, r);
  }
  const envs = new Map<string, { succ: number; orgs: Set<string>; fail: number }>();
  for (const r of latest.values()) {
    let e = envs.get(r.env_hash);
    if (!e) envs.set(r.env_hash, (e = { succ: 0, orgs: new Set(), fail: 0 }));
    const w = clampWeight(r.weight);
    if (r.resolved) {
      if (w > 0) {
        e.succ += w;
        e.orgs.add(r.principal);
      }
    } else e.fail += w;
  }
  const excusing = new Set<string>();
  for (const [env, e] of envs)
    if (e.orgs.size >= MIN_SUCCESS_ENV_ORGS && e.succ >= MIN_SUCCESS_ENV_WEIGHT && e.succ > e.fail) excusing.add(env);
  const perOrg = new Map<string, StoredReceipt>();
  for (const r of latest.values()) {
    if (!r.resolved && excusing.has(r.env_hash)) continue;
    const prev = perOrg.get(r.principal);
    if (!prev || r.at > prev.at || (r.at === prev.at && !r.resolved)) perOrg.set(r.principal, r);
  }
  let failure = 0;
  let total = 0;
  for (const r of perOrg.values()) {
    const w = clampWeight(r.weight);
    total += w;
    if (!r.resolved) failure += w;
  }
  return { failure, total, success_envs: [...excusing].sort() };
}

/**
 * active -> contested at CONTEST_FAILURE_WEIGHT (and ratio >= CONTEST_FAILURE_RATIO);
 * active|contested -> stale_reverify at STALE_FAILURE_WEIGHT (same ratio). Never moves back up
 * automatically and never touches stale_reverify / retired claims.
 */
export function nextStateFromReceipts(current: PromotedState, agg: ReceiptAggregate): PromotedState {
  if (current !== "active" && current !== "contested") return current;
  if (agg.total <= 0) return current;
  const ratio = agg.failure / agg.total;
  if (ratio < CONTEST_FAILURE_RATIO) return current;
  if (agg.failure >= STALE_FAILURE_WEIGHT) return "stale_reverify";
  if (current === "active" && agg.failure >= CONTEST_FAILURE_WEIGHT) return "contested";
  return current;
}
