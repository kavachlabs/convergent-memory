/**
 * Job 6: mine failures. Clusters that never converge become a gap report for the site owner.
 * Input is COUNTS ONLY (the room never exposes staged claim content), and the report is closed:
 * hex signatures, enums and bounded numbers. No free text from agents ever reaches it.
 *
 * k-anonymity (review M10): a failure is reported only when at least MIN_GAP_ORGS distinct organisations saw it
 * ("a failure seen by one organisation never converges, so it is never published"). Counts are bucketed
 * (bucketCount) and timestamps rounded down to the UTC day, so a report cannot be matched to one org's activity.
 */

import { FIX_KINDS, HEX64_RE, K, RISK_TIER, isFixKind, isValidRoomId, roomOrigin, type FixKind } from "@cm/shared";

export interface FailureClusterStat {
  room: string;
  error_sig: string;
  /** Null when no fix has been proposed yet. */
  kind: FixKind | null;
  reports: number;
  /** Distinct organisations that reported. */
  orgs: number;
  /** Distinct competing fixes. */
  variants: number;
  first_seen: number;
  last_seen: number;
}

export type GapReason = "below_threshold" | "split_fixes" | "no_fix_proposed" | "tier3_never_promotes";

export interface Gap {
  room: string;
  error_sig: string;
  kind: FixKind | null;
  reason: GapReason;
  reports: number;
  orgs: number;
  /** Organisations needed to converge (K for the claim's tier). */
  needed_orgs: number;
  variants: number;
  first_seen: number;
  last_seen: number;
}

export interface GapReport {
  version: 1;
  /** Web origin, or the pkg/cli room id. */
  site: string;
  generated_at: number;
  gaps: Gap[];
}

export interface MineOptions {
  now: number;
  /** A cluster must be at least this old to count as "never converging". Default 7 days. */
  minAgeMs?: number;
  /** Ignore clusters with fewer reports. Default 2. */
  minReports?: number;
  /** Ignore clusters seen by fewer distinct organisations. Default (and floor) MIN_GAP_ORGS. */
  minOrgs?: number;
}

const DAY = 86_400_000;
/** A gap needs at least this many distinct organisations; lower values passed in minOrgs are raised to it. */
export const MIN_GAP_ORGS = 2;
/** Published count buckets: a count is reported as the largest bucket floor it reaches. */
export const COUNT_BUCKETS = [2, 3, 5, 10, 25, 50, 100, 250, 1000] as const;

/** Round a count down to its bucket floor (0 and 1 stay as they are; they never reach a report anyway). */
export function bucketCount(n: number): number {
  const v = Math.floor(n);
  let out = v < COUNT_BUCKETS[0] ? Math.max(0, v) : COUNT_BUCKETS[0];
  for (const b of COUNT_BUCKETS) if (v >= b) out = b;
  return out;
}

/** Round a timestamp (ms) down to the start of its UTC day. */
export const roundToDay = (t: number): number => Math.floor(t / DAY) * DAY;

export function mineFailures(stats: readonly FailureClusterStat[], opts: MineOptions): GapReport[] {
  const minAge = opts.minAgeMs ?? 7 * DAY;
  const minReports = opts.minReports ?? 2;
  const minOrgs = Math.max(MIN_GAP_ORGS, opts.minOrgs ?? MIN_GAP_ORGS);
  const bySite = new Map<string, Gap[]>();
  for (const s of stats) {
    if (!isValidRoomId(s.room) || !HEX64_RE.test(s.error_sig)) continue;
    if (s.kind !== null && !isFixKind(s.kind)) continue;
    if (![s.reports, s.orgs, s.variants, s.first_seen, s.last_seen].every((n) => Number.isFinite(n) && n >= 0)) continue;
    if (s.reports < minReports || s.orgs < minOrgs || opts.now - s.first_seen < minAge) continue;
    const tier = s.kind ? RISK_TIER[s.kind] : 1;
    const needed = Number.isFinite(K[tier]) ? K[tier] : 0;
    const reason: GapReason =
      s.kind === null
        ? "no_fix_proposed"
        : s.variants > 1
          ? "split_fixes"
          : tier === 3
            ? "tier3_never_promotes"
            : "below_threshold";
    // A single-variant cluster with enough orgs is about to converge, not a gap.
    if (reason === "below_threshold" && s.orgs >= needed) continue;
    const gap: Gap = {
      room: s.room,
      error_sig: s.error_sig,
      kind: s.kind,
      reason,
      reports: bucketCount(s.reports),
      orgs: bucketCount(s.orgs),
      needed_orgs: needed,
      variants: bucketCount(s.variants),
      first_seen: roundToDay(s.first_seen),
      last_seen: roundToDay(s.last_seen),
    };
    const site = roomOrigin(s.room) ?? s.room;
    (bySite.get(site) ?? bySite.set(site, []).get(site)!).push(gap);
  }
  return [...bySite]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([site, gaps]) => ({
      version: 1 as const,
      site,
      generated_at: roundToDay(opts.now),
      gaps: gaps.sort((a, b) => b.reports - a.reports || a.error_sig.localeCompare(b.error_sig)),
    }));
}

export const GAP_REASONS: readonly GapReason[] = ["below_threshold", "split_fixes", "no_fix_proposed", "tier3_never_promotes"];

/** Closed-shape check, used by tests and by consumers of the JSON. */
export function isValidGapReport(v: unknown): v is GapReport {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  const keys = Object.keys(r).sort().join(",");
  if (keys !== "gaps,generated_at,site,version" || r.version !== 1 || typeof r.site !== "string") return false;
  if (!Array.isArray(r.gaps)) return false;
  const gapKeys = "error_sig,first_seen,kind,last_seen,needed_orgs,orgs,reason,reports,room,variants";
  return r.gaps.every((g: unknown) => {
    if (typeof g !== "object" || g === null) return false;
    const o = g as Record<string, unknown>;
    return (
      Object.keys(o).sort().join(",") === gapKeys &&
      typeof o.error_sig === "string" &&
      HEX64_RE.test(o.error_sig) &&
      (o.kind === null || (FIX_KINDS as readonly unknown[]).includes(o.kind)) &&
      (GAP_REASONS as readonly unknown[]).includes(o.reason)
    );
  });
}
