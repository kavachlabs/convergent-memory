/**
 * Canonical serialisation.
 *  - canonicalJson: deterministic JSON (sorted keys, no whitespace) used for signing and log leaves.
 *  - canonicalFix:  value-normalised fix (case, versions, endpoint spelling) used for clustering.
 *  - clusterKey / sameCluster: online exact-match clustering rule (section 6 rule 2).
 */

import type { Claim, Fix, FixByKind, FixKind } from "./claim";
import { coerceVersion, formatVersion, rangesOverlap } from "./semver";

/**
 * Deterministic JSON: object keys sorted by UTF-16 code unit order, `undefined` properties omitted,
 * arrays kept in order. Throws on non-finite numbers, bigint, functions and symbols.
 */
export function canonicalJson(value: unknown): string {
  return ser(value);
}

function ser(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new TypeError("canonicalJson: non-finite number");
      return JSON.stringify(Object.is(v, -0) ? 0 : v);
    case "string":
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v)) return "[" + v.map((x) => (x === undefined ? "null" : ser(x))).join(",") + "]";
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o)
        .filter((k) => o[k] !== undefined)
        .sort();
      return "{" + keys.map((k) => JSON.stringify(k) + ":" + ser(o[k])).join(",") + "}";
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof v}`);
  }
}

/** Bytes an agent signs for a claim: canonicalJson of the claim exactly as submitted (no value normalisation). */
export function canonicalClaimJson(claim: Claim): string {
  return canonicalJson(claim);
}

const ENDPOINT_PREFIX_RE = /^(get|post|put|patch|delete|head|options) (\/.*)$/i;

/** Canonical symbol: endpoints get an upper-case method, ":param" -> "{param}", no trailing "/". */
export function canonicalSymbol(symbol: string): string {
  const m = ENDPOINT_PREFIX_RE.exec(symbol);
  if (!m) return symbol;
  let path = m[2]!
    .split("/")
    .map((seg) => (seg.startsWith(":") && seg.length > 1 ? "{" + seg.slice(1) + "}" : seg))
    .join("/");
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return m[1]!.toUpperCase() + " " + path;
}

function canonicalVersion(v: string): string {
  const c = coerceVersion(v);
  return c ? formatVersion(c) : v;
}

/**
 * Value-normalised copy of a fix for clustering. Case is folded only where the underlying thing is
 * case-insensitive (HTTP methods, header names, runtime names); code identifiers stay case-sensitive.
 */
export function canonicalFix<K extends FixKind>(kind: K, fix: FixByKind[K]): FixByKind[K];
export function canonicalFix(kind: FixKind, fix: Fix): Fix {
  switch (kind) {
    case "rename_param": {
      const f = fix as FixByKind["rename_param"];
      return { symbol: canonicalSymbol(f.symbol), from: f.from, to: f.to };
    }
    case "remove_param": {
      const f = fix as FixByKind["remove_param"];
      return { symbol: canonicalSymbol(f.symbol), param: f.param };
    }
    case "add_header": {
      const f = fix as FixByKind["add_header"];
      return { symbol: canonicalSymbol(f.symbol), header: f.header.toLowerCase(), value_kind: f.value_kind };
    }
    case "rename_import": {
      const f = fix as FixByKind["rename_import"];
      return { module: f.module, from: f.from, to: f.to };
    }
    case "move_import": {
      const f = fix as FixByKind["move_import"];
      return { name: f.name, from_module: f.from_module, to_module: f.to_module };
    }
    case "rename_symbol": {
      const f = fix as FixByKind["rename_symbol"];
      return { from: canonicalSymbol(f.from), to: canonicalSymbol(f.to) };
    }
    case "change_default": {
      const f = fix as FixByKind["change_default"];
      const value = typeof f.value === "number" && Object.is(f.value, -0) ? 0 : f.value;
      return { symbol: canonicalSymbol(f.symbol), option: f.option, value };
    }
    case "min_version": {
      const f = fix as FixByKind["min_version"];
      return f.target === "runtime"
        ? { target: "runtime", name: f.name, version: canonicalVersion(f.version) }
        : { target: "dependency", name: f.name, version: canonicalVersion(f.version) };
    }
    case "config_key": {
      const f = fix as FixByKind["config_key"];
      return { file: f.file.replace(/^\.\//, ""), from: f.from, to: f.to };
    }
    case "make_async": {
      const f = fix as FixByKind["make_async"];
      return { symbol: canonicalSymbol(f.symbol), await_call: true };
    }
    case "replace_chain": {
      const f = fix as FixByKind["replace_chain"];
      return { from_symbol: canonicalSymbol(f.from_symbol), to_symbol: canonicalSymbol(f.to_symbol) };
    }
    case "move_response_field": {
      const f = fix as FixByKind["move_response_field"];
      return { symbol: canonicalSymbol(f.symbol), from_path: f.from_path, to_path: f.to_path };
    }
  }
}

/** canonicalJson(canonicalFix(kind, fix)). */
export function canonicalFixJson<K extends FixKind>(kind: K, fix: FixByKind[K]): string {
  return canonicalJson(canonicalFix(kind, fix));
}

/**
 * Exact-match cluster key: error_sig + kind + canonical fix. Two staged claims are in the same online
 * cluster iff their keys are equal AND their version ranges overlap (see sameCluster).
 */
export function clusterKey(c: Pick<Claim, "error_sig" | "kind" | "fix">): string {
  return c.error_sig + "|" + c.kind + "|" + canonicalFixJson(c.kind, c.fix as never);
}

export function sameCluster(
  a: Pick<Claim, "error_sig" | "kind" | "fix" | "version_range">,
  b: Pick<Claim, "error_sig" | "kind" | "fix" | "version_range">,
): boolean {
  return clusterKey(a) === clusterKey(b) && rangesOverlap(a.version_range, b.version_range);
}
