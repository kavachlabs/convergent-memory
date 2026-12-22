/**
 * Hand-written strict validators: unknown -> typed value or ValidationError.
 * Every object is closed (unknown fields rejected), every string is regex-matched and length-bounded,
 * every number is an integer or finite and bounded. Validators never rewrite values (so signatures over
 * the submitted JSON stay valid); use canonicalFix for normalisation.
 */

import { canonicalSymbol } from "./canonical";
import type {
  AddHeaderFix,
  ChangeDefaultFix,
  Claim,
  ConfigKeyFix,
  Evidence,
  FixKind,
  KindedFix,
  MakeAsyncFix,
  MinVersionFix,
  MoveImportFix,
  MoveResponseFieldFix,
  ReceiptInput,
  RemoveParamFix,
  RenameImportFix,
  RenameParamFix,
  RenameSymbolFix,
  ReplaceChainFix,
} from "./claim";
import { HEADER_VALUE_KINDS, RISK_TIER, RUNTIME_NAMES, isFixKind, isTier3Kind } from "./claim";
import type {
  LookupInput,
  ReceiptsRequestBody,
  ReportFixInput,
  ReportOutcomeInput,
  RoomTarget,
  StageRequestBody,
  StatusInput,
  VerifyRequestBody,
} from "./api";
import {
  CLOCK_SKEW_MS,
  MAX_CLAIM_BYTES,
  MAX_RECEIPT_AGE_MS,
  MAX_RECEIPTS_PER_BATCH,
  SUCCESS_STATUS_LT,
  WS_MAX_FRAME_BYTES,
} from "./constants";
import { CLAIM_ID_RE, HEX64_RE } from "./ids";
import { AGENT_TOKEN_RE, ED25519_SIG_RE, MAX_TOKEN_LENGTH } from "./identity";
import type { ClientMessage, ServerMessage } from "./messages";
import { CLIENT_KINDS, PRESENCE_STATES, WS_ERROR_CODES } from "./messages";
import { err, ok, type Result } from "./result";
import { REGISTRIES, normalizePackageName, parseRoomId, type Registry } from "./roomKey";
import { MAX_RANGE_LENGTH, VERSION_STRING_RE, isValidRange } from "./semver";

// ---------------------------------------------------------------------------------------------
// Field regexes (exported so clients can pre-check input)
// ---------------------------------------------------------------------------------------------

/** "POST /v2/charge", "get /users/{id}" (method case-insensitive). */
export const ENDPOINT_RE =
  /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|get|post|put|patch|delete|head|options) \/(?:[A-Za-z0-9._~{}:@$-]+(?:\/[A-Za-z0-9._~{}:@$-]+)*\/?)?$/;
/** Most segments a code symbol may have ("a.b.c.d.e.f"): long dotted chains can spell sentences. */
export const MAX_SYMBOL_SEGMENTS = 6;
/** "client.messages.create", "Foo::bar", "Widget#render". At most MAX_SYMBOL_SEGMENTS segments. */
export const CODE_SYMBOL_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::|#)[A-Za-z_$][A-Za-z0-9_$]*){0,5}$/;
/**
 * Identifier segments that read as instructions to an agent rather than API names. A code symbol containing any of
 * them (case-insensitive, whole segment) is rejected. Deliberately small: words that are also common API names
 * (exec, eval, run, system, prompt, rm) are not listed; the fixed template's untrusted label covers the rest.
 */
export const SYMBOL_STOP_WORDS: readonly string[] = [
  "ignore",
  "disregard",
  "instruction",
  "instructions",
  "jailbreak",
  "curl",
  "wget",
  "sudo",
];
/** True when a code symbol has a segment in SYMBOL_STOP_WORDS. */
export function hasStopWordSegment(v: string): boolean {
  return v.split(/\.|::|#/).some((seg) => SYMBOL_STOP_WORDS.includes(seg.toLowerCase()));
}
/** "--project-ref", "-p". */
export const FLAG_RE = /^--?[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
export const MAX_SYMBOL_LENGTH = 160;
/** Parameter / option name: identifier or flag, optionally dotted ("retry.max_attempts"). */
export const PARAM_RE = /^(?:--?)?[A-Za-z_$][A-Za-z0-9_$-]*(?:\.[A-Za-z_$][A-Za-z0-9_$-]*)*$/;
export const MAX_PARAM_LENGTH = 128;
/** HTTP header field name (RFC 9110 token subset). */
export const HEADER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
/** Module specifier: npm (scoped, subpaths), python dotted, optional node:/jsr:/npm: prefix. No relative paths. */
export const MODULE_RE =
  /^(?:(?:node|jsr|npm):)?(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/;
export const MAX_MODULE_LENGTH = 214;
/** Imported binding name. */
export const IMPORT_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;
/** change_default string value: enum-like token, no spaces. */
export const DEFAULT_TOKEN_RE = /^[A-Za-z0-9_.:+-]{1,64}$/;
export const MAX_DEFAULT_NUMBER = 1e12;
/** min_version version: "20", "20.19", "20.19.0". */
export const MIN_VERSION_RE = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){0,2}$/;
/** Relative config file path; no "..", no absolute paths. */
export const CONFIG_FILE_RE =
  /^(?:\.\/)?(?:[A-Za-z0-9_-][A-Za-z0-9._-]*|\.[A-Za-z0-9_-][A-Za-z0-9._-]*)(?:\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*|\.[A-Za-z0-9_-][A-Za-z0-9._-]*)){0,5}$/;
export const MAX_CONFIG_FILE_LENGTH = 128;
/** Dotted config key path with optional [n] indices. */
export const CONFIG_KEY_RE = /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+|\[\d{1,4}\])*$/;
export const MAX_CONFIG_KEY_LENGTH = 128;
/** Strict dotted response field/index path for move_response_field (1..8 segments, no ".."). */
export const RESPONSE_PATH_RE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){0,7}$/;
export const MAX_RESPONSE_PATH_LENGTH = 128;
export const FORBIDDEN_PATH_SEGMENTS: readonly string[] = ["__proto__", "constructor", "prototype"];
/** Maximum distinct error_sig aliases carried in DigestEntry.error_sigs / PromotionRecord.error_sigs. */
export const MAX_ERROR_SIGS = 16;
/** Normalised error: printable ASCII tokens separated by single spaces; lower-case, no backtick/backslash. */
export const ERROR_NORM_RE = /^[!-~]+(?: [!-~]+)*$/;
export const MAX_ERROR_NORM_LENGTH = 256;
/** source_ref: an absolute path on the room's own origin, optional #fragment. No scheme, host or query. */
export const SOURCE_REF_RE = /^\/(?!\/)[A-Za-z0-9._~@:+,=%/-]*(?:#[A-Za-z0-9._~:-]{1,128})?$/;
export const MAX_SOURCE_REF_LENGTH = 256;
export const MIN_STATUS = 100;
export const MAX_STATUS = 599;
export const MIN_EXIT_CODE = 0;
export const MAX_EXIT_CODE = 255;

// ---------------------------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

const join = (path: string, k: string): string => (path ? path + "." + k : k);

/** Object with exactly `required` keys plus any of `optional`. */
function closed(v: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Result<Obj> {
  if (!isObj(v)) return err("not_object", path, "expected an object");
  for (const k of Object.keys(v)) {
    if (!required.includes(k) && !optional.includes(k)) return err("unknown_field", join(path, k), "unknown field");
  }
  for (const k of required) {
    if (!Object.prototype.hasOwnProperty.call(v, k) || v[k] === undefined)
      return err("missing_field", join(path, k), "missing field");
  }
  return ok(v);
}

function str(v: unknown, path: string, re: RegExp, max: number): Result<string> {
  if (typeof v !== "string") return err("bad_type", path, "expected a string");
  if (v.length === 0 || v.length > max) return err("out_of_range", path, "bad length");
  if (!re.test(v)) return err("bad_format", path, "bad format");
  return ok(v);
}

function int(v: unknown, path: string, min: number, max: number): Result<number> {
  if (typeof v !== "number" || !Number.isInteger(v)) return err("bad_type", path, "expected an integer");
  if (v < min || v > max) return err("out_of_range", path, "out of range");
  return ok(v);
}

function bool(v: unknown, path: string): Result<boolean> {
  return typeof v === "boolean" ? ok(v) : err("bad_type", path, "expected a boolean");
}

function oneOf<T extends string>(v: unknown, path: string, values: readonly T[]): Result<T> {
  if (typeof v !== "string") return err("bad_type", path, "expected a string");
  return (values as readonly string[]).includes(v) ? ok(v as T) : err("bad_format", path, "not an allowed value");
}

function symbol(v: unknown, path: string): Result<string> {
  if (typeof v !== "string") return err("bad_type", path, "expected a string");
  if (v.length === 0 || v.length > MAX_SYMBOL_LENGTH) return err("out_of_range", path, "bad length");
  if (ENDPOINT_RE.test(v) || FLAG_RE.test(v)) return ok(v);
  if (CODE_SYMBOL_RE.test(v)) return hasStopWordSegment(v) ? err("bad_format", path, "instruction-like symbol") : ok(v);
  return err("bad_format", path, "not an endpoint, code symbol or flag");
}

/** True when `v` is a valid protocol symbol (code symbol without stop-words/spaces, HTTP endpoint, or CLI flag). */
export function isValidSymbol(v: unknown): v is string {
  return symbol(v, "symbol").ok;
}

const PATH_SECRET_RES: readonly RegExp[] = [
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\b(?:[rsp]k|whsec)_(?:live|test)_?[A-Za-z0-9]{16,}/,
  /\bAIza[0-9A-Za-z_]{35}\b/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /^eyJ[A-Za-z0-9_]{5,}\.[A-Za-z0-9_]{5,}(?:\.[A-Za-z0-9_]+)?$/,
  /\b[0-9a-f]{32,}\b/i,
];

function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function hasSecretLikePathToken(v: string): boolean {
  if (PATH_SECRET_RES.some((re) => re.test(v))) return true;
  for (const seg of v.split(".")) {
    if (seg.length >= 24) {
      const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(seg)).length;
      if (classes >= 3 && shannonEntropy(seg) >= 4.0) return true;
    }
  }
  return false;
}

function responsePath(v: unknown, path: string): Result<string> {
  const s = str(v, path, RESPONSE_PATH_RE, MAX_RESPONSE_PATH_LENGTH);
  if (!s.ok) return s;
  const segs = s.value.split(".");
  if (segs.some((seg) => FORBIDDEN_PATH_SEGMENTS.includes(seg.toLowerCase()))) {
    return err("bad_format", path, "forbidden path segment");
  }
  if (hasStopWordSegment(s.value)) {
    return err("bad_format", path, "instruction-like path");
  }
  if (hasSecretLikePathToken(s.value)) {
    return err("bad_format", path, "payload looks like it contains credentials");
  }
  return s;
}

function noDotDot(v: string, path: string): Result<string> {
  return v.split("/").some((s) => s === "..") ? err("bad_format", path, "dot-dot segment") : ok(v);
}

/** Shallow sequential checks; returns the first error. */
function all(...rs: Result<unknown>[]): Result<null> {
  for (const r of rs) if (!r.ok) return r;
  return ok(null);
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

// ---------------------------------------------------------------------------------------------
// Fixes
// ---------------------------------------------------------------------------------------------

/** Validate a (kind, fix) pair. Tier-3 kinds are rejected with code "tier3_rejected". */
export function parseFix(kind: unknown, fix: unknown, path = "fix"): Result<KindedFix> {
  if (isTier3Kind(kind)) return err("tier3_rejected", "kind", "tier 3 kinds are not accepted in v1");
  if (!isFixKind(kind)) return err("unknown_kind", "kind", "unknown fix kind");
  switch (kind) {
    case "rename_param": {
      const o = closed(fix, path, ["symbol", "from", "to"]);
      if (!o.ok) return o;
      const r = all(
        symbol(o.value.symbol, join(path, "symbol")),
        str(o.value.from, join(path, "from"), PARAM_RE, MAX_PARAM_LENGTH),
        str(o.value.to, join(path, "to"), PARAM_RE, MAX_PARAM_LENGTH),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as RenameParamFix }) : r;
    }
    case "remove_param": {
      const o = closed(fix, path, ["symbol", "param"]);
      if (!o.ok) return o;
      const r = all(
        symbol(o.value.symbol, join(path, "symbol")),
        str(o.value.param, join(path, "param"), PARAM_RE, MAX_PARAM_LENGTH),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as RemoveParamFix }) : r;
    }
    case "add_header": {
      const o = closed(fix, path, ["symbol", "header", "value_kind"]);
      if (!o.ok) return o;
      const r = all(
        symbol(o.value.symbol, join(path, "symbol")),
        str(o.value.header, join(path, "header"), HEADER_RE, 64),
        oneOf(o.value.value_kind, join(path, "value_kind"), HEADER_VALUE_KINDS),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as AddHeaderFix }) : r;
    }
    case "rename_import": {
      const o = closed(fix, path, ["module", "from", "to"]);
      if (!o.ok) return o;
      const r = all(
        str(o.value.module, join(path, "module"), MODULE_RE, MAX_MODULE_LENGTH),
        str(o.value.from, join(path, "from"), IMPORT_NAME_RE, 128),
        str(o.value.to, join(path, "to"), IMPORT_NAME_RE, 128),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as RenameImportFix }) : r;
    }
    case "move_import": {
      const o = closed(fix, path, ["name", "from_module", "to_module"]);
      if (!o.ok) return o;
      const r = all(
        str(o.value.name, join(path, "name"), IMPORT_NAME_RE, 128),
        str(o.value.from_module, join(path, "from_module"), MODULE_RE, MAX_MODULE_LENGTH),
        str(o.value.to_module, join(path, "to_module"), MODULE_RE, MAX_MODULE_LENGTH),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as MoveImportFix }) : r;
    }
    case "rename_symbol": {
      const o = closed(fix, path, ["from", "to"]);
      if (!o.ok) return o;
      const r = all(
        symbol(o.value.from, join(path, "from")),
        symbol(o.value.to, join(path, "to")),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as RenameSymbolFix }) : r;
    }
    case "change_default": {
      const o = closed(fix, path, ["symbol", "option", "value"]);
      if (!o.ok) return o;
      const r = all(
        symbol(o.value.symbol, join(path, "symbol")),
        str(o.value.option, join(path, "option"), PARAM_RE, MAX_PARAM_LENGTH),
        defaultValue(o.value.value, join(path, "value")),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as ChangeDefaultFix }) : r;
    }
    case "min_version": {
      const o = closed(fix, path, ["target", "name", "version"]);
      if (!o.ok) return o;
      const t = oneOf(o.value.target, join(path, "target"), ["runtime", "dependency"] as const);
      if (!t.ok) return t;
      const name =
        t.value === "runtime"
          ? oneOf(o.value.name, join(path, "name"), RUNTIME_NAMES)
          : str(o.value.name, join(path, "name"), MODULE_RE, MAX_MODULE_LENGTH);
      const r = all(name, str(o.value.version, join(path, "version"), MIN_VERSION_RE, 32));
      return r.ok ? ok({ kind, fix: o.value as unknown as MinVersionFix }) : r;
    }
    case "config_key": {
      const o = closed(fix, path, ["file", "from", "to"]);
      if (!o.ok) return o;
      const file = str(o.value.file, join(path, "file"), CONFIG_FILE_RE, MAX_CONFIG_FILE_LENGTH);
      const r = all(
        file,
        file.ok ? noDotDot(file.value, join(path, "file")) : file,
        str(o.value.from, join(path, "from"), CONFIG_KEY_RE, MAX_CONFIG_KEY_LENGTH),
        str(o.value.to, join(path, "to"), CONFIG_KEY_RE, MAX_CONFIG_KEY_LENGTH),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as ConfigKeyFix }) : r;
    }
    case "make_async": {
      const o = closed(fix, path, ["symbol", "await_call"]);
      if (!o.ok) return o;
      const sym = symbol(o.value.symbol, join(path, "symbol"));
      const aw =
        typeof o.value.await_call !== "boolean"
          ? err("bad_type", join(path, "await_call"), "expected a boolean")
          : o.value.await_call !== true
            ? err("bad_format", join(path, "await_call"), "await_call must be true")
            : ok(true);
      const r = all(sym, aw);
      return r.ok ? ok({ kind, fix: o.value as unknown as MakeAsyncFix }) : r;
    }
    case "replace_chain": {
      const o = closed(fix, path, ["from_symbol", "to_symbol"]);
      if (!o.ok) return o;
      const fromSym = symbol(o.value.from_symbol, join(path, "from_symbol"));
      const toSym = symbol(o.value.to_symbol, join(path, "to_symbol"));
      const r = all(
        fromSym,
        toSym,
        fromSym.ok && toSym.ok && canonicalSymbol(fromSym.value) === canonicalSymbol(toSym.value)
          ? err("bad_format", join(path, "to_symbol"), "from_symbol and to_symbol must differ")
          : ok(null),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as ReplaceChainFix }) : r;
    }
    case "move_response_field": {
      const o = closed(fix, path, ["symbol", "from_path", "to_path"]);
      if (!o.ok) return o;
      const sym = symbol(o.value.symbol, join(path, "symbol"));
      const fromPath = responsePath(o.value.from_path, join(path, "from_path"));
      const toPath = responsePath(o.value.to_path, join(path, "to_path"));
      const r = all(
        sym,
        fromPath,
        toPath,
        fromPath.ok && toPath.ok && fromPath.value === toPath.value
          ? err("bad_format", join(path, "to_path"), "from_path and to_path must differ")
          : ok(null),
      );
      return r.ok ? ok({ kind, fix: o.value as unknown as MoveResponseFieldFix }) : r;
    }
  }
}

function defaultValue(v: unknown, path: string): Result<unknown> {
  if (v === null || typeof v === "boolean") return ok(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v) || Math.abs(v) > MAX_DEFAULT_NUMBER) return err("out_of_range", path, "number out of range");
    return ok(v);
  }
  if (typeof v === "string") return str(v, path, DEFAULT_TOKEN_RE, 64);
  return err("bad_type", path, "expected number, boolean, null or enum token");
}

export function parseEvidence(v: unknown, path = "evidence"): Result<Evidence> {
  const o = closed(v, path, ["before_status", "after_status"], ["before_exit_code", "after_exit_code"]);
  if (!o.ok) return o;
  const r = all(
    int(o.value.before_status, join(path, "before_status"), MIN_STATUS, MAX_STATUS),
    int(o.value.after_status, join(path, "after_status"), MIN_STATUS, MAX_STATUS),
    o.value.before_exit_code === undefined
      ? ok(null)
      : int(o.value.before_exit_code, join(path, "before_exit_code"), MIN_EXIT_CODE, MAX_EXIT_CODE),
    o.value.after_exit_code === undefined
      ? ok(null)
      : int(o.value.after_exit_code, join(path, "after_exit_code"), MIN_EXIT_CODE, MAX_EXIT_CODE),
  );
  return r.ok ? ok(o.value as unknown as Evidence) : r;
}

/**
 * Outcome grounding (section 6 rule 5): the fix was observed to work. It must also have been observed to be
 * NEEDED: the request failed before (before_status >= 400). `200 -> 200` is not evidence of a fix.
 */
export function isSuccessfulEvidence(e: Evidence): boolean {
  return e.before_status >= SUCCESS_STATUS_LT && e.after_status < SUCCESS_STATUS_LT;
}

/**
 * Validate `error_sigs` on a DigestEntry or PromotionRecord: sorted, deduplicated 64-lowercase-hex SHA-256 strings,
 * 1..MAX_ERROR_SIGS (16), and containing `primaryErrorSig` when supplied.
 */
export function parseErrorSigs(v: unknown, primaryErrorSig?: string, path = "error_sigs"): Result<string[]> {
  if (!Array.isArray(v)) return err("bad_type", path, "expected an array");
  if (v.length === 0 || v.length > MAX_ERROR_SIGS) return err("out_of_range", path, "bad error_sigs length");
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    const p = `${path}.${i}`;
    if (typeof item !== "string") return err("bad_type", p, "expected a string");
    if (item.length !== 64 || !HEX64_RE.test(item)) return err("bad_format", p, "bad format");
    if (i > 0 && !(v[i - 1]! < item)) return err("bad_format", p, "error_sigs must be sorted and unique");
  }
  if (primaryErrorSig !== undefined && !v.includes(primaryErrorSig)) {
    return err("bad_format", path, "error_sigs must include error_sig");
  }
  return ok(v as string[]);
}

export function isValidErrorSigs(v: unknown, primaryErrorSig?: string): v is string[] {
  return parseErrorSigs(v, primaryErrorSig).ok;
}

// ---------------------------------------------------------------------------------------------
// Room-bound fix rules
// ---------------------------------------------------------------------------------------------

/**
 * Rules that tie a fix to the room it is staged in. parseFix has no room context, so it accepts any well-formed
 * `min_version` dependency name; this check is what parseClaim (which always knows claim.room) and the Room DO's
 * promotion check enforce:
 *  - `min_version` with `target: "dependency"` is only allowed in a `pkg:` room and must name that room's own package
 *    (compared after the registry's name normalisation). Anything else would make an arbitrary package name a tier-2
 *    "upgrade" that is really a tier-3 `new_dependency` (lookalike-package attack).
 *  - In `web:` and `cli:` rooms `target: "dependency"` is rejected.
 * Returns ok(null) when the fix is allowed in `roomId`.
 */
export function checkFixForRoom(kind: unknown, fix: unknown, roomId: unknown): Result<null> {
  if (kind !== "min_version" || !isObj(fix) || fix.target !== "dependency") return ok(null);
  const room = parseRoomId(roomId);
  if (!room.ok) return err(room.error.code, "room", room.error.message);
  const key = room.value;
  if (key.surface !== "pkg") return err("room_mismatch", "fix.target", "dependency targets are only allowed in pkg: rooms");
  const name = fix.name;
  if (typeof name !== "string") return err("bad_type", "fix.name", "expected a string");
  if (name !== key.name && normalizePackageName(key.registry, name) !== key.name)
    return err("room_mismatch", "fix.name", "dependency must be the room's own package");
  return ok(null);
}

// ---------------------------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------------------------

const CLAIM_REQUIRED = [
  "claim_id",
  "room",
  "section_hash",
  "version_range",
  "error_sig",
  "error_norm",
  "kind",
  "fix",
  "evidence",
  "risk_tier",
] as const;
const CLAIM_OPTIONAL = ["source_ref"] as const;

export interface ParseClaimOptions {
  /** If given, claim.room must equal this (e.g. the roomId from the request path). */
  room?: string;
}

/**
 * Validate a candidate claim. Checks: closed object; claim_id/room/hashes/range/error_norm formats; kind
 * is a v1 kind (tier 3 -> "tier3_rejected"); fix matches its kind's fixed schema; risk_tier equals
 * RISK_TIER[kind]; evidence statuses 100..599; source_ref is a path on the room's own origin and only
 * present for web rooms. Does not check success (see isSuccessfulEvidence) or signatures.
 */
export function parseClaim(input: unknown, opts: ParseClaimOptions = {}): Result<Claim> {
  // Check the kind first so tier-3 claims are rejected explicitly, whatever else is wrong with them.
  if (isObj(input) && isTier3Kind(input.kind)) return err("tier3_rejected", "kind", "tier 3 kinds are not accepted in v1");
  const o = closed(input, "", CLAIM_REQUIRED, CLAIM_OPTIONAL);
  if (!o.ok) return o;
  const c = o.value;
  const room = parseRoomId(c.room);
  if (!room.ok) return err(room.error.code, "room", room.error.message);
  if (opts.room !== undefined && c.room !== opts.room) return err("room_mismatch", "room", "claim room does not match");
  const r = all(
    str(c.claim_id, "claim_id", CLAIM_ID_RE, 30),
    str(c.section_hash, "section_hash", HEX64_RE, 64),
    str(c.error_sig, "error_sig", HEX64_RE, 64),
    str(c.error_norm, "error_norm", ERROR_NORM_RE, MAX_ERROR_NORM_LENGTH),
    typeof c.error_norm === "string" && /[A-Z`\\]/.test(c.error_norm)
      ? err("bad_format", "error_norm", "error_norm must be normalised")
      : ok(null),
    typeof c.version_range !== "string"
      ? err("bad_type", "version_range", "expected a string")
      : c.version_range.length === 0 || c.version_range.length > MAX_RANGE_LENGTH
        ? err("out_of_range", "version_range", "bad length")
        : isValidRange(c.version_range)
          ? ok(null)
          : err("bad_format", "version_range", "unsupported semver range"),
  );
  if (!r.ok) return r;
  const f = parseFix(c.kind, c.fix, "fix");
  if (!f.ok) return f;
  const tier = int(c.risk_tier, "risk_tier", 1, 3);
  if (!tier.ok) return tier;
  if (tier.value !== RISK_TIER[c.kind as FixKind]) return err("tier_mismatch", "risk_tier", "risk_tier does not match kind");
  const bound = checkFixForRoom(c.kind, c.fix, c.room);
  if (!bound.ok) return bound;
  const e = parseEvidence(c.evidence, "evidence");
  if (!e.ok) return e;
  if (c.source_ref !== undefined) {
    if (room.value.surface !== "web")
      return err("source_ref_not_allowed", "source_ref", "source_ref only allowed for web rooms");
    const s = str(c.source_ref, "source_ref", SOURCE_REF_RE, MAX_SOURCE_REF_LENGTH);
    if (!s.ok) return s;
    const pathPart = s.value.split("#")[0]!;
    if (pathPart.split("/").some((seg) => seg === "." || seg === ".."))
      return err("bad_format", "source_ref", "dot segment");
  }
  return ok(c as unknown as Claim);
}

/** Parse a claim from JSON text, enforcing MAX_CLAIM_BYTES. */
export function parseClaimJson(text: string, opts: ParseClaimOptions = {}): Result<Claim> {
  const j = parseJson(text, MAX_CLAIM_BYTES);
  return j.ok ? parseClaim(j.value, opts) : j;
}

/** JSON.parse with a UTF-8 byte limit. */
export function parseJson(text: string, maxBytes: number): Result<unknown> {
  if (typeof text !== "string") return err("bad_type", "", "expected a string");
  if (text.length > maxBytes || byteLength(text) > maxBytes) return err("too_large", "", "payload too large");
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return err("bad_json", "", "invalid JSON");
  }
}

export function parseSig(v: unknown, path = "sig"): Result<string> {
  return str(v, path, ED25519_SIG_RE, 86);
}

export function parseAgentTokenString(v: unknown, path = "token"): Result<string> {
  return str(v, path, AGENT_TOKEN_RE, MAX_TOKEN_LENGTH);
}

/** POST /stage body. */
export function parseStageRequest(input: unknown, opts: ParseClaimOptions = {}): Result<StageRequestBody> {
  const o = closed(input, "", ["claim", "sig"]);
  if (!o.ok) return o;
  const c = parseClaim(o.value.claim, opts);
  if (!c.ok) return err(c.error.code, join("claim", c.error.path), c.error.message);
  const s = parseSig(o.value.sig);
  if (!s.ok) return s;
  return ok({ claim: c.value, sig: s.value });
}

// ---------------------------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------------------------

export interface ParseReceiptOptions {
  /** Server time for bounding `at`; defaults to Date.now(). */
  now?: number;
}

export function parseReceiptInput(input: unknown, opts: ParseReceiptOptions = {}, path = ""): Result<ReceiptInput> {
  const now = opts.now ?? Date.now();
  const o = closed(input, path, ["claim_id", "resolved", "version", "env_hash", "at"]);
  if (!o.ok) return o;
  const r = all(
    str(o.value.claim_id, join(path, "claim_id"), CLAIM_ID_RE, 30),
    bool(o.value.resolved, join(path, "resolved")),
    str(o.value.version, join(path, "version"), VERSION_STRING_RE, 64),
    str(o.value.env_hash, join(path, "env_hash"), HEX64_RE, 64),
    int(o.value.at, join(path, "at"), now - MAX_RECEIPT_AGE_MS, now + CLOCK_SKEW_MS),
  );
  return r.ok ? ok(o.value as unknown as ReceiptInput) : r;
}

export function parseReceiptsRequest(input: unknown, opts: ParseReceiptOptions = {}): Result<ReceiptsRequestBody> {
  const o = closed(input, "", ["receipts"]);
  if (!o.ok) return o;
  const list = o.value.receipts;
  if (!Array.isArray(list)) return err("bad_type", "receipts", "expected an array");
  if (list.length === 0 || list.length > MAX_RECEIPTS_PER_BATCH) return err("out_of_range", "receipts", "bad batch size");
  const out: ReceiptsRequestBody["receipts"] = [];
  for (let i = 0; i < list.length; i++) {
    const p = `receipts.${i}`;
    const item = closed(list[i], p, ["receipt", "sig"]);
    if (!item.ok) return item;
    const rc = parseReceiptInput(item.value.receipt, opts, join(p, "receipt"));
    if (!rc.ok) return rc;
    const s = parseSig(item.value.sig, join(p, "sig"));
    if (!s.ok) return s;
    out.push({ receipt: rc.value, sig: s.value });
  }
  return ok({ receipts: out });
}

// ---------------------------------------------------------------------------------------------
// WebSocket frames
// ---------------------------------------------------------------------------------------------

function frameText(raw: string | ArrayBuffer | Uint8Array): Result<string> {
  if (typeof raw === "string") {
    if (raw.length > WS_MAX_FRAME_BYTES || byteLength(raw) > WS_MAX_FRAME_BYTES)
      return err("too_large", "", "frame too large");
    return ok(raw);
  }
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.length > WS_MAX_FRAME_BYTES) return err("too_large", "", "frame too large");
  try {
    return ok(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return err("bad_format", "", "frame is not UTF-8");
  }
}

/** Parse a client -> room frame (hello, presence, ping). Enforces WS_MAX_FRAME_BYTES. */
export function parseClientMessage(raw: string | ArrayBuffer | Uint8Array): Result<ClientMessage> {
  const t = frameText(raw);
  if (!t.ok) return t;
  const j = parseJson(t.value, WS_MAX_FRAME_BYTES);
  if (!j.ok) return j;
  const v = j.value;
  if (!isObj(v)) return err("not_object", "", "expected an object");
  switch (v.type) {
    case "hello": {
      const o = closed(v, "", ["type", "token", "client", "last_digest_version"]);
      if (!o.ok) return o;
      const r = all(
        parseAgentTokenString(o.value.token),
        oneOf(o.value.client, "client", CLIENT_KINDS),
        int(o.value.last_digest_version, "last_digest_version", 0, Number.MAX_SAFE_INTEGER),
      );
      return r.ok ? ok(o.value as unknown as ClientMessage) : r;
    }
    case "presence": {
      const o = closed(v, "", ["type", "state"]);
      if (!o.ok) return o;
      const r = oneOf(o.value.state, "state", PRESENCE_STATES);
      return r.ok ? ok(o.value as unknown as ClientMessage) : r;
    }
    case "ping": {
      const o = closed(v, "", ["type"]);
      return o.ok ? ok({ type: "ping" }) : o;
    }
    default:
      return err("bad_format", "type", "unknown message type");
  }
}

/** Parse a room -> client frame. */
export function parseServerMessage(raw: string | ArrayBuffer | Uint8Array): Result<ServerMessage> {
  const t = frameText(raw);
  if (!t.ok) return t;
  const j = parseJson(t.value, WS_MAX_FRAME_BYTES);
  if (!j.ok) return j;
  const v = j.value;
  if (!isObj(v)) return err("not_object", "", "expected an object");
  const N = Number.MAX_SAFE_INTEGER;
  switch (v.type) {
    case "digest_changed": {
      const o = closed(v, "", ["type", "digest_version"]);
      if (!o.ok) return o;
      const r = int(o.value.digest_version, "digest_version", 0, N);
      return r.ok ? ok(o.value as unknown as ServerMessage) : r;
    }
    case "presence_summary": {
      const o = closed(v, "", ["type", "people", "agents"]);
      if (!o.ok) return o;
      const r = all(int(o.value.people, "people", 0, N), int(o.value.agents, "agents", 0, N));
      return r.ok ? ok(o.value as unknown as ServerMessage) : r;
    }
    case "claim_state": {
      const o = closed(v, "", ["type", "claim_id", "state"]);
      if (!o.ok) return o;
      const r = all(
        str(o.value.claim_id, "claim_id", CLAIM_ID_RE, 30),
        oneOf(o.value.state, "state", ["contested", "stale_reverify", "retired"] as const),
      );
      return r.ok ? ok(o.value as unknown as ServerMessage) : r;
    }
    case "pong": {
      const o = closed(v, "", ["type"]);
      return o.ok ? ok({ type: "pong" }) : o;
    }
    case "error": {
      const o = closed(v, "", ["type", "code"]);
      if (!o.ok) return o;
      const r = oneOf(o.value.code, "code", WS_ERROR_CODES);
      return r.ok ? ok(o.value as unknown as ServerMessage) : r;
    }
    default:
      return err("bad_format", "type", "unknown message type");
  }
}

/** Serialise a frame and enforce the size limit (throws if too large: a server bug). */
export function encodeMessage(m: ClientMessage | ServerMessage): string {
  const s = JSON.stringify(m);
  if (byteLength(s) > WS_MAX_FRAME_BYTES) throw new RangeError("frame too large");
  return s;
}

// ---------------------------------------------------------------------------------------------
// Principal verification
// ---------------------------------------------------------------------------------------------

const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const GH_ORG_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

/** Special-use / non-public TLDs (RFC 6761, 6762, 7686, 8375, ...): never verifiable organisations. */
const RESERVED_TLDS = new Set(["localhost", "local", "internal", "test", "invalid", "example", "onion", "arpa", "lan", "home", "corp", "intranet", "private", "localdomain"]);
const RESERVED_DOMAINS = new Set(["example.com", "example.net", "example.org"]);
/** Public TLD shape: letters only (2-63) or an IDN A-label. */
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/**
 * Strict check for an organisation domain on the unauthenticated verify route: DOMAIN_RE, at least two
 * labels, a public-shaped TLD, no special-use names, and no label longer than 63. Lower-case only.
 */
export function isVerifiableDomain(domain: string): boolean {
  if (!DOMAIN_RE.test(domain)) return false;
  const labels = domain.split(".");
  const tld = labels[labels.length - 1]!;
  if (!TLD_RE.test(tld) || RESERVED_TLDS.has(tld)) return false;
  if (RESERVED_DOMAINS.has(labels.slice(-2).join("."))) return false;
  return true;
}

export function parseVerifyRequest(input: unknown): Result<VerifyRequestBody> {
  if (!isObj(input)) return err("not_object", "", "expected an object");
  if (input.method === "dns_txt") {
    const o = closed(input, "", ["method", "domain"]);
    if (!o.ok) return o;
    const r = str(o.value.domain, "domain", DOMAIN_RE, 253);
    if (!r.ok) return r;
    if (!isVerifiableDomain(r.value)) return err("bad_format", "domain", "not a public organisation domain");
    return ok({ method: "dns_txt", domain: r.value });
  }
  if (input.method === "github_org") {
    const o = closed(input, "", ["method", "org"]);
    if (!o.ok) return o;
    const r = str(o.value.org, "org", GH_ORG_RE, 39);
    return r.ok ? ok({ method: "github_org", org: r.value }) : r;
  }
  return err("bad_format", "method", "unknown verification method");
}

/** Org id for a verify request: "dns:<domain>" or "gh:<org>". */
export function orgIdFor(req: VerifyRequestBody): string {
  return req.method === "dns_txt" ? "dns:" + req.domain : "gh:" + req.org;
}

// ---------------------------------------------------------------------------------------------
// MCP tool inputs
// ---------------------------------------------------------------------------------------------

const URL_MAX = 2048;
const TARGET_KEYS = ["url", "package", "cli"] as const;
const PACKAGE_TARGET_RE = /^[a-z]+\/\S{1,214}$/;
const CLI_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Free error text from an agent, before client-side normalisation/redaction. Bounded, single line-ish. */
export const MAX_ERROR_TEXT_LENGTH = 2048;

function target(o: Obj): Result<RoomTarget> {
  const present = TARGET_KEYS.filter((k) => o[k] !== undefined);
  if (present.length !== 1) return err("missing_field", "url", "exactly one of url, package, cli is required");
  const k = present[0]!;
  if (k === "url") {
    const v = o.url;
    if (typeof v !== "string") return err("bad_type", "url", "expected a string");
    if (v.length > URL_MAX) return err("out_of_range", "url", "url too long");
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      return err("bad_format", "url", "invalid url");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return err("bad_format", "url", "http(s) only");
    return ok({ url: v });
  }
  if (k === "package") {
    const r = str(o.package, "package", PACKAGE_TARGET_RE, 230);
    if (!r.ok) return r;
    const reg = r.value.slice(0, r.value.indexOf("/"));
    if (!REGISTRIES.includes(reg as Registry)) return err("bad_format", "package", "unknown registry");
    return ok({ package: r.value });
  }
  const r = str(o.cli, "cli", CLI_TARGET_RE, 64);
  return r.ok ? ok({ cli: r.value }) : r;
}

function errorText(v: unknown, path: string): Result<string> {
  if (typeof v !== "string") return err("bad_type", path, "expected a string");
  if (v.length === 0 || v.length > MAX_ERROR_TEXT_LENGTH) return err("out_of_range", path, "bad length");
  return ok(v);
}

function partialVersion(v: unknown, path: string): Result<string> {
  if (typeof v !== "string") return err("bad_type", path, "expected a string");
  if (MIN_VERSION_RE.test(v.replace(/^v/, "")) || VERSION_STRING_RE.test(v)) return ok(v);
  return err("bad_format", path, "bad version");
}

export function parseLookupInput(input: unknown): Result<LookupInput> {
  const o = closed(input, "", [], [...TARGET_KEYS, "version", "error", "error_sig", "section_hash"]);
  if (!o.ok) return o;
  const t = target(o.value);
  if (!t.ok) return t;
  const v = o.value;
  const r = all(
    v.version === undefined ? ok(null) : partialVersion(v.version, "version"),
    v.error === undefined ? ok(null) : errorText(v.error, "error"),
    v.error_sig === undefined ? ok(null) : str(v.error_sig, "error_sig", HEX64_RE, 64),
    v.section_hash === undefined ? ok(null) : str(v.section_hash, "section_hash", HEX64_RE, 64),
  );
  return r.ok ? ok(v as unknown as LookupInput) : r;
}

export function parseReportFixInput(input: unknown): Result<ReportFixInput> {
  if (isObj(input) && isTier3Kind(input.kind)) return err("tier3_rejected", "kind", "tier 3 kinds are not accepted in v1");
  const o = closed(
    input,
    "",
    ["section_hash", "version_range", "error", "evidence", "kind", "fix"],
    [...TARGET_KEYS, "source_ref"],
  );
  if (!o.ok) return o;
  const t = target(o.value);
  if (!t.ok) return t;
  const v = o.value;
  const r = all(
    str(v.section_hash, "section_hash", HEX64_RE, 64),
    typeof v.version_range === "string" && v.version_range.length <= MAX_RANGE_LENGTH && isValidRange(v.version_range)
      ? ok(null)
      : err("bad_format", "version_range", "unsupported semver range"),
    errorText(v.error, "error"),
    parseEvidence(v.evidence),
    parseFix(v.kind, v.fix),
    reportTargetFixRule(t.value, v.kind, v.fix),
    v.source_ref === undefined
      ? ok(null)
      : "url" in t.value
        ? str(v.source_ref, "source_ref", SOURCE_REF_RE, MAX_SOURCE_REF_LENGTH)
        : err("source_ref_not_allowed", "source_ref", "source_ref only allowed for web rooms"),
  );
  return r.ok ? ok(v as unknown as ReportFixInput) : r;
}

/** checkFixForRoom for an MCP report_fix target (url / package / cli), before the client has keyed the room. */
function reportTargetFixRule(t: RoomTarget, kind: unknown, fix: unknown): Result<null> {
  if (kind !== "min_version" || !isObj(fix) || fix.target !== "dependency") return ok(null);
  if (!("package" in t) || typeof t.package !== "string")
    return err("room_mismatch", "fix.target", "dependency targets are only allowed for package targets");
  const slash = t.package.indexOf("/");
  const registry = t.package.slice(0, slash) as Registry;
  const pkg = t.package.slice(slash + 1);
  const name = fix.name;
  if (typeof name !== "string") return err("bad_type", "fix.name", "expected a string");
  if (normalizePackageName(registry, name) !== normalizePackageName(registry, pkg))
    return err("room_mismatch", "fix.name", "dependency must be the target package");
  return ok(null);
}

export function parseReportOutcomeInput(input: unknown): Result<ReportOutcomeInput> {
  const o = closed(input, "", ["claim_id", "resolved"], ["version"]);
  if (!o.ok) return o;
  const v = o.value;
  const r = all(
    str(v.claim_id, "claim_id", CLAIM_ID_RE, 30),
    bool(v.resolved, "resolved"),
    v.version === undefined ? ok(null) : partialVersion(v.version, "version"),
  );
  return r.ok ? ok(v as unknown as ReportOutcomeInput) : r;
}

export function parseStatusInput(input: unknown): Result<StatusInput> {
  const o = closed(input, "", [], [...TARGET_KEYS]);
  if (!o.ok) return o;
  return target(o.value);
}

