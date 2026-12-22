/**
 * Small, dependency-free semver subset sufficient for claim version ranges.
 *
 * Versions: MAJOR.MINOR.PATCH with optional -prerelease and +build (build ignored).
 * Ranges: `||`-separated sets of space-separated comparators. Each comparator is
 *   [op]partial  with op in  >= <= > < = ^ ~  (or none), partial = X | X.Y | X.Y.Z with x/X/* wildcards,
 * or a hyphen range `A - B`. Examples: ">=5.0.0 <6", "^5.1", "5.x", "~1.2.3", "1.2 - 2", "*".
 *
 * Prerelease rule (node-semver): a prerelease version only satisfies a comparator set if some comparator
 * in that set names the same MAJOR.MINOR.PATCH with a prerelease tag.
 * Overlap treats ranges as continuous intervals (ignores the prerelease rule).
 */

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly (string | number)[];
}

const NUM = "(0|[1-9]\\d{0,8})";
const PRE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const VERSION_RE = new RegExp(
  `^v?${NUM}\\.${NUM}\\.${NUM}(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);
const XR = "(0|[1-9]\\d{0,8}|x|X|\\*)";
const PARTIAL_RE = new RegExp(
  `^v?${XR}(?:\\.${XR}(?:\\.${XR}(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?)?)?(?:\\+[0-9A-Za-z-.]+)?$`,
);

/** Maximum length of a range string accepted anywhere. */
export const MAX_RANGE_LENGTH = 64;
/** Strict version string check (MAJOR.MINOR.PATCH[-pre]). */
export const VERSION_STRING_RE = VERSION_RE;

export function parseVersion(s: string): SemVer | null {
  if (typeof s !== "string" || s.length > 64) return null;
  const m = VERSION_RE.exec(s.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  };
}

/**
 * Lenient version coercion for observed versions: accepts "20", "20.19", "v5.1.0" and pads with zeros.
 * Returns null on anything that is not a (partial) numeric version.
 */
export function coerceVersion(s: string): SemVer | null {
  if (typeof s !== "string" || s.length > 64) return null;
  const full = parseVersion(s);
  if (full) return full;
  const m = /^v?(0|[1-9]\d{0,8})(?:\.(0|[1-9]\d{0,8}))?(?:\.(0|[1-9]\d{0,8}))?$/.exec(s.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2] ?? 0), patch: Number(m[3] ?? 0), prerelease: [] };
}

export function formatVersion(v: SemVer): string {
  const base = `${v.major}.${v.minor}.${v.patch}`;
  return v.prerelease.length ? `${base}-${v.prerelease.join(".")}` : base;
}

export function compareVersions(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (!ap.length && !bp.length) return 0;
  if (!ap.length) return 1;
  if (!bp.length) return -1;
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const x = ap[i];
    const y = bp[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x < y ? -1 : 1;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

interface Bound {
  v: SemVer;
  inclusive: boolean;
}

/** One comparator set as a (possibly unbounded) interval. */
export interface Interval {
  lo: Bound | null;
  hi: Bound | null;
  /** MAJOR.MINOR.PATCH tuples whose prereleases are allowed (node-semver prerelease rule). */
  preTuples: readonly string[];
}

/** Parsed range: union of intervals. An empty union never matches. */
export interface Range {
  sets: readonly Interval[];
}

const V = (major: number, minor: number, patch: number, prerelease: (string | number)[] = []): SemVer => ({
  major,
  minor,
  patch,
  prerelease,
});

interface Partial {
  major: number | null;
  minor: number | null;
  patch: number | null;
  prerelease: (string | number)[];
}

function parsePartial(s: string): Partial | null {
  const m = PARTIAL_RE.exec(s);
  if (!m) return null;
  const n = (x: string | undefined): number | null =>
    x === undefined || x === "x" || x === "X" || x === "*" ? null : Number(x);
  const major = n(m[1]);
  let minor = n(m[2]);
  let patch = n(m[3]);
  if (major === null) {
    minor = null;
    patch = null;
  } else if (minor === null) patch = null;
  const prerelease = m[4] && patch !== null ? m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { major, minor, patch, prerelease };
}

function tupleKey(v: SemVer): string {
  return `${v.major}.${v.minor}.${v.patch}`;
}

function lower(p: Partial): SemVer {
  return V(p.major ?? 0, p.minor ?? 0, p.patch ?? 0, p.prerelease);
}

/** Exclusive upper bound of an X-range partial (e.g. 5 -> 6.0.0, 5.1 -> 5.2.0). null if unbounded. */
function xUpper(p: Partial): SemVer | null {
  if (p.major === null) return null;
  if (p.minor === null) return V(p.major + 1, 0, 0);
  if (p.patch === null) return V(p.major, p.minor + 1, 0);
  return null;
}

function comparatorToInterval(tok: string): Interval | null {
  const m = /^(>=|<=|>|<|=|\^|~>?)?\s*(.*)$/.exec(tok);
  if (!m) return null;
  const op = m[1] ?? "";
  const p = parsePartial(m[2] ?? "");
  if (!p) return null;
  const pre = p.prerelease.length ? [tupleKey(lower(p))] : [];
  const lo = lower(p);
  switch (op) {
    case "":
    case "=": {
      if (p.patch !== null) return { lo: { v: lo, inclusive: true }, hi: { v: lo, inclusive: true }, preTuples: pre };
      const up = xUpper(p);
      return {
        lo: p.major === null ? null : { v: lo, inclusive: true },
        hi: up ? { v: up, inclusive: false } : null,
        preTuples: pre,
      };
    }
    case ">=":
      return { lo: p.major === null ? null : { v: lo, inclusive: true }, hi: null, preTuples: pre };
    case ">": {
      if (p.major === null) return { lo: null, hi: { v: V(0, 0, 0), inclusive: false }, preTuples: [] }; // >* matches nothing
      if (p.patch !== null) return { lo: { v: lo, inclusive: false }, hi: null, preTuples: pre };
      return { lo: { v: xUpper(p)!, inclusive: true }, hi: null, preTuples: pre };
    }
    case "<": {
      if (p.major === null) return { lo: null, hi: { v: V(0, 0, 0), inclusive: false }, preTuples: [] };
      return { lo: null, hi: { v: lo, inclusive: false }, preTuples: pre };
    }
    case "<=": {
      if (p.major === null) return { lo: null, hi: null, preTuples: pre };
      if (p.patch !== null) return { lo: null, hi: { v: lo, inclusive: true }, preTuples: pre };
      return { lo: null, hi: { v: xUpper(p)!, inclusive: false }, preTuples: pre };
    }
    case "~":
    case "~>": {
      if (p.major === null) return { lo: null, hi: null, preTuples: pre };
      const up = p.minor === null ? V(p.major + 1, 0, 0) : V(p.major, p.minor + 1, 0);
      return { lo: { v: lo, inclusive: true }, hi: { v: up, inclusive: false }, preTuples: pre };
    }
    case "^": {
      if (p.major === null) return { lo: null, hi: null, preTuples: pre };
      let up: SemVer;
      if (p.major > 0 || p.minor === null) up = V(p.major + 1, 0, 0);
      else if (p.minor > 0 || p.patch === null) up = V(0, p.minor + 1, 0);
      else up = V(0, 0, p.patch + 1);
      return { lo: { v: lo, inclusive: true }, hi: { v: up, inclusive: false }, preTuples: pre };
    }
  }
  return null;
}

function intersect(a: Interval, b: Interval): Interval {
  let lo = a.lo;
  if (b.lo) {
    if (!lo) lo = b.lo;
    else {
      const c = compareVersions(b.lo.v, lo.v);
      if (c > 0 || (c === 0 && !b.lo.inclusive)) lo = b.lo;
    }
  }
  let hi = a.hi;
  if (b.hi) {
    if (!hi) hi = b.hi;
    else {
      const c = compareVersions(b.hi.v, hi.v);
      if (c < 0 || (c === 0 && !b.hi.inclusive)) hi = b.hi;
    }
  }
  return { lo, hi, preTuples: [...a.preTuples, ...b.preTuples] };
}

function isEmpty(i: Interval): boolean {
  if (!i.lo || !i.hi) return false;
  const c = compareVersions(i.lo.v, i.hi.v);
  return c > 0 || (c === 0 && !(i.lo.inclusive && i.hi.inclusive));
}

function parseSet(set: string): Interval | null {
  const s = set.trim();
  const ANY: Interval = { lo: null, hi: null, preTuples: [] };
  if (s === "" || s === "*" || s === "x" || s === "X") return ANY;
  const hy = /^(\S+)\s+-\s+(\S+)$/.exec(s);
  if (hy) {
    const a = parsePartial(hy[1]!);
    const b = parsePartial(hy[2]!);
    if (!a || !b) return null;
    const lo = comparatorToInterval(">=" + hy[1]!);
    if (!lo) return null;
    let hi: Interval | null;
    if (b.patch !== null) hi = comparatorToInterval("<=" + hy[2]!);
    else {
      // A partial upper bound includes its whole X-range: "1 - 2" means <3.0.0.
      const up = xUpper(b);
      hi = { lo: null, hi: up ? { v: up, inclusive: false } : null, preTuples: [] };
    }
    if (!hi) return null;
    return intersect(lo, hi);
  }
  // Allow "op version" with a space after the operator, e.g. ">= 5.0.0".
  const toks = s.replace(/(>=|<=|>|<|=|\^|~>?)\s+/g, "$1").split(/\s+/);
  let acc: Interval = ANY;
  for (const t of toks) {
    const i = comparatorToInterval(t);
    if (!i) return null;
    acc = intersect(acc, i);
  }
  return acc;
}

/** Parse a range string. Returns null if it is not in the supported subset or longer than MAX_RANGE_LENGTH. */
export function parseRange(range: string): Range | null {
  if (typeof range !== "string" || range.length > MAX_RANGE_LENGTH) return null;
  const parts = range.split("||");
  const sets: Interval[] = [];
  for (const p of parts) {
    if (parts.length > 1 && p.trim() === "") return null;
    const i = parseSet(p);
    if (!i) return null;
    sets.push(i);
  }
  return { sets };
}

export function isValidRange(range: string): boolean {
  return parseRange(range) !== null;
}

function inInterval(v: SemVer, i: Interval): boolean {
  if (i.lo) {
    const c = compareVersions(v, i.lo.v);
    if (c < 0 || (c === 0 && !i.lo.inclusive)) return false;
  }
  if (i.hi) {
    const c = compareVersions(v, i.hi.v);
    if (c > 0 || (c === 0 && !i.hi.inclusive)) return false;
  }
  return true;
}

/**
 * True when `version` is inside `range`. `version` may be partial ("20.19") and is coerced.
 * Returns false (never throws) on unparsable input.
 */
export function satisfies(version: string | SemVer, range: string | Range): boolean {
  const v = typeof version === "string" ? coerceVersion(version) : version;
  const r = typeof range === "string" ? parseRange(range) : range;
  if (!v || !r) return false;
  return r.sets.some((i) => {
    if (isEmpty(i) || !inInterval(v, i)) return false;
    if (v.prerelease.length && !i.preTuples.includes(tupleKey(v))) return false;
    return true;
  });
}

/** True when two ranges share at least one version (continuous-interval semantics). False on parse failure. */
export function rangesOverlap(a: string | Range, b: string | Range): boolean {
  const ra = typeof a === "string" ? parseRange(a) : a;
  const rb = typeof b === "string" ? parseRange(b) : b;
  if (!ra || !rb) return false;
  for (const x of ra.sets) for (const y of rb.sets) if (!isEmpty(intersect(x, y))) return true;
  return false;
}

/**
 * Canonical string form of a range: each set as ">=lo <hi" (or "<=hi", "*"), sets joined by " || ".
 * Two ranges with the same canonical form match exactly the same versions (modulo prerelease rule).
 * Returns null on parse failure. Empty sets render as "<0.0.0-0".
 */
export function normalizeRange(range: string): string | null {
  const r = parseRange(range);
  if (!r) return null;
  const out = r.sets.map((i) => {
    if (isEmpty(i)) return "<0.0.0-0";
    if (i.lo && i.hi && i.lo.inclusive && i.hi.inclusive && compareVersions(i.lo.v, i.hi.v) === 0) {
      return formatVersion(i.lo.v);
    }
    const parts: string[] = [];
    if (i.lo) parts.push((i.lo.inclusive ? ">=" : ">") + formatVersion(i.lo.v));
    if (i.hi) parts.push((i.hi.inclusive ? "<=" : "<") + formatVersion(i.hi.v));
    return parts.length ? parts.join(" ") : "*";
  });
  return out.join(" || ");
}
