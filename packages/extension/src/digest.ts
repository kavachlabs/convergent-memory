/**
 * Defensive parsing of the digest served by the gateway. Only closed, typed fields survive; anything
 * malformed is dropped. Strings are additionally restricted to printable ASCII without markup characters,
 * so even a compromised gateway cannot smuggle markup or free text into the panel.
 */

import {
  CLAIM_ID_RE,
  FIX_KINDS,
  isValidErrorSigs,
  SECTION_HASH_RE,
  type DefaultValue,
  type Digest,
  type DigestEntry,
  type FixKind,
} from "@cm/shared";

const SAFE_STR = /^[\x20-\x7e]{1,200}$/;
const FORBIDDEN = /[<>"'`\\]/;
const HEX64 = SECTION_HASH_RE;

function str(v: unknown): string | null {
  return typeof v === "string" && SAFE_STR.test(v) && !FORBIDDEN.test(v) ? v : null;
}
function int(v: unknown, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : null;
}
function rec(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseFix(kind: FixKind, raw: unknown): DigestEntry["fix"] | null {
  const f = rec(raw);
  if (!f) return null;
  switch (kind) {
    case "rename_param": {
      const symbol = str(f.symbol), from = str(f.from), to = str(f.to);
      return symbol && from && to ? { symbol, from, to } : null;
    }
    case "remove_param": {
      const symbol = str(f.symbol), param = str(f.param);
      return symbol && param ? { symbol, param } : null;
    }
    case "add_header": {
      const symbol = str(f.symbol), header = str(f.header), vk = str(f.value_kind);
      return symbol && header && vk ? ({ symbol, header, value_kind: vk } as DigestEntry["fix"]) : null;
    }
    case "rename_import": {
      const module = str(f.module), from = str(f.from), to = str(f.to);
      return module && from && to ? { module, from, to } : null;
    }
    case "move_import": {
      const name = str(f.name), from_module = str(f.from_module), to_module = str(f.to_module);
      return name && from_module && to_module ? { name, from_module, to_module } : null;
    }
    case "rename_symbol": {
      const from = str(f.from), to = str(f.to);
      return from && to ? { from, to } : null;
    }
    case "change_default": {
      const symbol = str(f.symbol), option = str(f.option);
      const v = f.value;
      let value: DefaultValue | undefined;
      if (typeof v === "number") value = Number.isFinite(v) ? v : undefined;
      else if (typeof v === "boolean" || v === null) value = v;
      else value = str(v) ?? undefined;
      return symbol && option && value !== undefined ? { symbol, option, value } : null;
    }
    case "min_version": {
      const target = f.target, name = str(f.name), version = str(f.version);
      if ((target !== "runtime" && target !== "dependency") || !name || !version) return null;
      return { target, name, version } as DigestEntry["fix"];
    }
    case "config_key": {
      const file = str(f.file), from = str(f.from), to = str(f.to);
      return file && from && to ? { file, from, to } : null;
    }
    case "make_async": {
      const symbol = str(f.symbol);
      return symbol && f.await_call === true ? { symbol, await_call: true } : null;
    }
    case "replace_chain": {
      const from_symbol = str(f.from_symbol), to_symbol = str(f.to_symbol);
      return from_symbol && to_symbol ? { from_symbol, to_symbol } : null;
    }
    case "move_response_field": {
      const symbol = str(f.symbol), from_path = str(f.from_path), to_path = str(f.to_path);
      return symbol && from_path && to_path ? { symbol, from_path, to_path } : null;
    }
  }
}

export function parseEntry(raw: unknown): DigestEntry | null {
  const e = rec(raw);
  if (!e) return null;
  const kind = e.kind;
  if (typeof kind !== "string" || !(FIX_KINDS as readonly string[]).includes(kind)) return null;
  const fix = parseFix(kind as FixKind, e.fix);
  const claim_id = typeof e.claim_id === "string" && CLAIM_ID_RE.test(e.claim_id) ? e.claim_id : null;
  const section_hash = typeof e.section_hash === "string" && HEX64.test(e.section_hash) ? e.section_hash : null;
  const error_sig = typeof e.error_sig === "string" && HEX64.test(e.error_sig) ? e.error_sig : null;
  if (error_sig && e.error_sigs !== undefined && !isValidErrorSigs(e.error_sigs, error_sig)) return null;
  const error_sigs = error_sig && e.error_sigs !== undefined ? [...(e.error_sigs as string[])] : undefined;
  const cluster_id = str(e.cluster_id);
  const version_range =
    typeof e.version_range === "string" && /^[0-9A-Za-z.<>=^~|* ,+-]{1,64}$/.test(e.version_range) ? e.version_range : null;
  const principals = int(e.principals, 1e6), vendors = int(e.vendors, 1e6);
  const log_index = int(e.log_index), promoted_at = int(e.promoted_at);
  const risk = e.risk_tier === 1 || e.risk_tier === 2 ? e.risk_tier : null;
  const ev = rec(e.evidence);
  const before = ev ? int(ev.before_status, 599) : null, after = ev ? int(ev.after_status, 599) : null;
  const beforeExit = ev?.before_exit_code === undefined ? undefined : int(ev.before_exit_code, 255);
  const afterExit = ev?.after_exit_code === undefined ? undefined : int(ev.after_exit_code, 255);
  if (
    !fix || !claim_id || !section_hash || !error_sig || !cluster_id || !version_range || principals === null ||
    vendors === null || log_index === null || promoted_at === null || risk === null || before === null ||
    after === null || beforeExit === null || afterExit === null || e.state !== "active"
  )
    return null;
  const evidence = {
    before_status: before,
    after_status: after,
    ...(beforeExit !== undefined ? { before_exit_code: beforeExit } : {}),
    ...(afterExit !== undefined ? { after_exit_code: afterExit } : {}),
  };
  return {
    claim_id, cluster_id, error_sig, ...(error_sigs !== undefined ? { error_sigs } : {}), section_hash, version_range, kind, fix, risk_tier: risk, state: "active",
    principals, vendors, evidence, promoted_at, log_index,
  } as DigestEntry;
}

export function parseDigest(raw: unknown): Digest | null {
  const d = rec(raw);
  if (!d) return null;
  const room = str(d.room);
  const digest_version = int(d.digest_version);
  const generated_at = int(d.generated_at);
  if (!room || digest_version === null || generated_at === null || !Array.isArray(d.claims)) return null;
  const claims: DigestEntry[] = [];
  for (const c of d.claims.slice(0, 2000)) {
    const p = parseEntry(c);
    if (p) claims.push(p);
  }
  return { room, digest_version, generated_at, claims };
}

/** One-line description built from a fixed template over typed fields. */
export function describeFix(e: DigestEntry): string {
  switch (e.kind) {
    case "rename_param":
      return `${e.fix.symbol}: rename ${e.fix.from} to ${e.fix.to}`;
    case "remove_param":
      return `${e.fix.symbol}: remove ${e.fix.param}`;
    case "add_header":
      return `${e.fix.symbol}: add header ${e.fix.header} (${e.fix.value_kind})`;
    case "rename_import":
      return `${e.fix.module}: rename import ${e.fix.from} to ${e.fix.to}`;
    case "move_import":
      return `${e.fix.name}: move import from ${e.fix.from_module} to ${e.fix.to_module}`;
    case "rename_symbol":
      return `rename ${e.fix.from} to ${e.fix.to}`;
    case "change_default":
      return `${e.fix.symbol}: default of ${e.fix.option} is now ${String(e.fix.value)}`;
    case "min_version":
      return `requires ${e.fix.name} ${e.fix.version} or newer`;
    case "config_key":
      return `${e.fix.file}: rename key ${e.fix.from} to ${e.fix.to}`;
    case "make_async":
      return `${e.fix.symbol}: await calls (now asynchronous)`;
    case "replace_chain":
      return `replace ${e.fix.from_symbol} with ${e.fix.to_symbol}`;
    case "move_response_field":
      return `${e.fix.symbol}: read ${e.fix.to_path} instead of ${e.fix.from_path}`;
  }
}
