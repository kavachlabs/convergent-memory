/**
 * Job 1: cluster near-matches (spec section 8). Pure: takes candidate claims, returns recommendations.
 * It never promotes and never touches staging; the Room DO alarm (or a test) supplies the input.
 *
 *  - merge: same room + error_sig + kind, strict canonical forms differ but loose canonical forms agree.
 *  - split: same room + error_sig, two or more valid variants with overlapping version ranges. Each
 *           variant must converge on its own.
 */

import {
  canonicalFix,
  canonicalJson,
  clusterKey,
  isSuccessfulEvidence,
  rangesOverlap,
  type Evidence,
  type FixKind,
  type KindedFix,
} from "@cm/shared";

export type NearMatchInput = KindedFix & {
  claim_id: string;
  room: string;
  error_sig: string;
  version_range: string;
  /** Organisation, when known (counts distinct orgs per variant). */
  org?: string;
  evidence?: Evidence;
};

export interface MergeRecommendation {
  action: "merge";
  room: string;
  error_sig: string;
  kind: FixKind;
  /** The loose canonical form all members agree on. */
  canonical: string;
  claim_ids: string[];
}

export interface SplitVariant {
  kind: FixKind;
  canonical: string;
  claim_ids: string[];
  orgs: number;
  version_ranges: string[];
}
export interface SplitRecommendation {
  action: "split";
  room: string;
  error_sig: string;
  variants: SplitVariant[];
}

export type ClusterRecommendation = MergeRecommendation | SplitRecommendation;

export interface ClusterReport {
  recommendations: ClusterRecommendation[];
  /** Claims ignored because their own evidence shows the fix did not work. */
  discarded: string[];
}

/** Strip quoting and trailing punctuation that authors sometimes add around identifiers. */
function looseString(s: string): string {
  let out = s.trim().replace(/\s+/g, " ");
  out = out.replace(/^[`'"]+|[`'"]+$/g, "");
  out = out.replace(/[;,.]+$/g, "");
  return out.trim();
}

function looseSymbol(s: string): string {
  const m = /^(get|post|put|patch|delete|head|options) (\/.*)$/i.exec(s);
  if (!m) return s;
  const path = m[2]!.split("?")[0]!.toLowerCase().replace(/\/+$/, "");
  return `${m[1]!.toUpperCase()} ${path === "" ? "/" : path}`;
}

/** Looser canonical form than shared canonicalFix: quoting, punctuation, query strings, endpoint path case. */
export function looseCanonical(c: KindedFix): string {
  const fix = canonicalFix(c.kind, c.fix as never) as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fix)) {
    if (typeof v !== "string") {
      out[k] = v;
      continue;
    }
    const s = looseString(v);
    out[k] = k === "symbol" || (c.kind === "rename_symbol" && (k === "from" || k === "to")) ? looseSymbol(s) : s;
  }
  return canonicalJson({ kind: c.kind, fix: out });
}

function strictKey(c: NearMatchInput): string {
  return clusterKey({ error_sig: c.error_sig, kind: c.kind, fix: c.fix } as never);
}

export function clusterNearMatches(claims: readonly NearMatchInput[]): ClusterReport {
  const discarded: string[] = [];
  const groups = new Map<string, NearMatchInput[]>();
  for (const c of claims) {
    if (c.evidence && !isSuccessfulEvidence(c.evidence)) {
      discarded.push(c.claim_id);
      continue;
    }
    const k = `${c.room}\u0000${c.error_sig}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(c);
  }

  const recommendations: ClusterRecommendation[] = [];
  for (const members of [...groups.values()].sort((a, b) => a[0]!.room.localeCompare(b[0]!.room) || a[0]!.error_sig.localeCompare(b[0]!.error_sig))) {
    const first = members[0]!;
    // Variants by loose canonical form.
    const variants = new Map<string, NearMatchInput[]>();
    for (const m of members) {
      const k = looseCanonical(m);
      (variants.get(k) ?? variants.set(k, []).get(k)!).push(m);
    }

    for (const [canonical, vm] of [...variants].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (new Set(vm.map(strictKey)).size > 1) {
        recommendations.push({
          action: "merge",
          room: first.room,
          error_sig: first.error_sig,
          kind: vm[0]!.kind,
          canonical,
          claim_ids: vm.map((x) => x.claim_id).sort(),
        });
      }
    }

    // Splits: connected components of variants whose version ranges overlap.
    const keys = [...variants.keys()].sort();
    const parent = new Map(keys.map((k) => [k, k]));
    const find = (k: string): string => {
      let r = k;
      while (parent.get(r) !== r) r = parent.get(r)!;
      return r;
    };
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const a = variants.get(keys[i]!)!;
        const b = variants.get(keys[j]!)!;
        if (a.some((x) => b.some((y) => rangesOverlap(x.version_range, y.version_range)))) {
          parent.set(find(keys[i]!), find(keys[j]!));
        }
      }
    }
    const comps = new Map<string, string[]>();
    for (const k of keys) (comps.get(find(k)) ?? comps.set(find(k), []).get(find(k))!).push(k);
    for (const comp of [...comps.values()].sort((a, b) => a[0]!.localeCompare(b[0]!))) {
      if (comp.length < 2) continue;
      recommendations.push({
        action: "split",
        room: first.room,
        error_sig: first.error_sig,
        variants: comp.map((k) => {
          const vm = variants.get(k)!;
          return {
            kind: vm[0]!.kind,
            canonical: k,
            claim_ids: vm.map((x) => x.claim_id).sort(),
            orgs: new Set(vm.map((x) => x.org).filter((o): o is string => !!o)).size,
            version_ranges: [...new Set(vm.map((x) => x.version_range))].sort(),
          };
        }),
      });
    }
  }
  return { recommendations, discarded: discarded.sort() };
}
