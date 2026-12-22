/**
 * Claim data model (spec section 4). Claims are closed: every field is an enum, a regex-matched
 * identifier, or a bounded number. There is no free-text field anywhere in served data.
 */

import type { PromotableTier, RiskTier } from "./constants";

// ---------------------------------------------------------------------------------------------
// Fix kinds
// ---------------------------------------------------------------------------------------------

/** Kinds accepted in v1 (tiers 1 and 2). */
export type FixKind =
  | "rename_param"
  | "remove_param"
  | "add_header"
  | "rename_import"
  | "move_import"
  | "rename_symbol"
  | "change_default"
  | "min_version"
  | "config_key"
  | "make_async"
  | "replace_chain"
  | "move_response_field";
/** Tier-3 kinds: recognised only so they can be rejected explicitly. Never accepted in v1. */
export type Tier3Kind = "new_dependency" | "new_host" | "exec_step";

export const FIX_KINDS: readonly FixKind[] = [
  "rename_param",
  "remove_param",
  "add_header",
  "rename_import",
  "move_import",
  "rename_symbol",
  "change_default",
  "min_version",
  "config_key",
  "make_async",
  "replace_chain",
  "move_response_field",
];
export const TIER3_KINDS: readonly Tier3Kind[] = ["new_dependency", "new_host", "exec_step"];

/** Risk tier per kind (section 4 table). */
export const RISK_TIER: Readonly<Record<FixKind | Tier3Kind, RiskTier>> = Object.freeze({
  rename_param: 1,
  remove_param: 1,
  add_header: 1,
  rename_import: 1,
  move_import: 1,
  rename_symbol: 1,
  change_default: 2,
  min_version: 2,
  config_key: 2,
  make_async: 2,
  replace_chain: 2,
  move_response_field: 2,
  new_dependency: 3,
  new_host: 3,
  exec_step: 3,
});

export function riskTierOf(kind: FixKind): PromotableTier;
export function riskTierOf(kind: FixKind | Tier3Kind): RiskTier;
export function riskTierOf(kind: FixKind | Tier3Kind): RiskTier {
  return RISK_TIER[kind];
}

export function isFixKind(k: unknown): k is FixKind {
  return typeof k === "string" && (FIX_KINDS as readonly string[]).includes(k);
}
export function isTier3Kind(k: unknown): k is Tier3Kind {
  return typeof k === "string" && (TIER3_KINDS as readonly string[]).includes(k);
}

/** Kinds of value a header must carry. The value itself is never stored. */
export type HeaderValueKind =
  | "uuid"
  | "api_key"
  | "bearer_token"
  | "api_version"
  | "date"
  | "content_type_json"
  | "content_type_form"
  | "boolean"
  | "integer"
  | "token";
export const HEADER_VALUE_KINDS: readonly HeaderValueKind[] = [
  "uuid",
  "api_key",
  "bearer_token",
  "api_version",
  "date",
  "content_type_json",
  "content_type_form",
  "boolean",
  "integer",
  "token",
];

/** Runtimes for min_version with target "runtime". */
export type RuntimeName =
  | "node"
  | "deno"
  | "bun"
  | "python"
  | "ruby"
  | "go"
  | "rust"
  | "java"
  | "dotnet"
  | "php"
  | "ios"
  | "android"
  | "typescript"
  | "cpp"
  | "cmake";
export const RUNTIME_NAMES: readonly RuntimeName[] = [
  "node",
  "deno",
  "bun",
  "python",
  "ruby",
  "go",
  "rust",
  "java",
  "dotnet",
  "php",
  "ios",
  "android",
  "typescript",
  "cpp",
  "cmake",
];

/** change_default value: a bounded finite number, a boolean, null, or an enum-like token (no spaces). */
export type DefaultValue = number | boolean | null | string;

/**
 * `symbol` (rename_param, add_header, change_default) is one of:
 *  - an HTTP endpoint: "POST /v2/charge" (method upper-case, path with optional {param} segments)
 *  - a code symbol: "client.messages.create", "Foo::bar"
 *  - a CLI flag: "--project-ref"
 */
export interface RenameParamFix {
  symbol: string;
  from: string;
  to: string;
}
export interface RemoveParamFix {
  symbol: string;
  param: string;
}
export interface AddHeaderFix {
  symbol: string;
  /** Header name; canonicalised to lower-case. */
  header: string;
  value_kind: HeaderValueKind;
}
export interface RenameImportFix {
  module: string;
  from: string;
  to: string;
}
export interface MoveImportFix {
  name: string;
  from_module: string;
  to_module: string;
}
export interface RenameSymbolFix {
  from: string;
  to: string;
}
export interface ChangeDefaultFix {
  symbol: string;
  option: string;
  value: DefaultValue;
}
/**
 * `target: "dependency"` is only valid in a `pkg:` room and must name that room's own package (checkFixForRoom in
 * validate.ts); anything else would smuggle a tier-3 new_dependency in at tier 2.
 */
export type MinVersionFix =
  | { target: "runtime"; name: RuntimeName; version: string }
  | { target: "dependency"; name: string; version: string };
export interface ConfigKeyFix {
  /** Relative config file path, e.g. "supabase/config.toml". */
  file: string;
  /** Dotted key path, e.g. "auth.site_url". */
  from: string;
  to: string;
}
export interface MakeAsyncFix {
  symbol: string;
  await_call: true;
}
export interface ReplaceChainFix {
  from_symbol: string;
  to_symbol: string;
}
export interface MoveResponseFieldFix {
  symbol: string;
  /** Strict dotted response field/index path, e.g. "choices.0.message.content". */
  from_path: string;
  /** Strict dotted response field/index path, e.g. "output_text". */
  to_path: string;
}

export interface FixByKind {
  rename_param: RenameParamFix;
  remove_param: RemoveParamFix;
  add_header: AddHeaderFix;
  rename_import: RenameImportFix;
  move_import: MoveImportFix;
  rename_symbol: RenameSymbolFix;
  change_default: ChangeDefaultFix;
  min_version: MinVersionFix;
  config_key: ConfigKeyFix;
  make_async: MakeAsyncFix;
  replace_chain: ReplaceChainFix;
  move_response_field: MoveResponseFieldFix;
}
export type Fix = FixByKind[FixKind];

/** Discriminated (kind, fix) pair. */
export type KindedFix = { [K in FixKind]: { kind: K; fix: FixByKind[K] } }[FixKind];

// ---------------------------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------------------------

export interface Evidence {
  /** HTTP status (100..599) observed before applying the fix. CLI clients map exit codes (see client-core). */
  before_status: number;
  /** HTTP status (100..599) observed after applying the fix. Successful evidence: before >= 400 and after < 400. */
  after_status: number;
  /** Optional raw CLI exit code (0..255) observed before applying the fix. */
  before_exit_code?: number;
  /** Optional raw CLI exit code (0..255) observed after applying the fix. */
  after_exit_code?: number;
}

interface ClaimBase {
  /** "clm_" + ULID. */
  claim_id: string;
  /** Canonical roomId (see roomKey.ts). */
  room: string;
  /** 64 lower-case hex. */
  section_hash: string;
  /** Semver range (semver.ts subset), max 64 chars. */
  version_range: string;
  /** 64 lower-case hex SHA-256 of error_norm. */
  error_sig: string;
  /** Normalised error (lower-case, single spaces, printable ASCII). Used for clustering; never served. */
  error_norm: string;
  evidence: Evidence;
  /** Must equal RISK_TIER[kind]. */
  risk_tier: PromotableTier;
  /** Optional path on the room's own origin ("/changelog#v5"). Only allowed for web rooms. */
  source_ref?: string;
}

/** A candidate claim as written by a client (the body of a stage request). Discriminated on `kind`. */
export type Claim = { [K in FixKind]: ClaimBase & { kind: K; fix: FixByKind[K] } }[FixKind];

/** Lifecycle states. `staged` is internal to the Room DO and never readable by any path. */
export type ClaimState = "staged" | "active" | "contested" | "stale_reverify" | "retired";
export type PromotedState = Exclude<ClaimState, "staged">;
export const PROMOTED_STATES: readonly PromotedState[] = ["active", "contested", "stale_reverify", "retired"];
/** States pushed in `claim_state` WS frames. */
export type ClaimStateChange = "contested" | "stale_reverify" | "retired";

/** Identity attested by the gateway after PrincipalRPC.verifyAgent succeeded. */
export interface VerifiedAgent {
  /** Organisation id (principal), e.g. "dns:acme.dev" or "gh:acme". */
  org: string;
  harness: string;
  vendor: string;
}

/**
 * Claim as passed gateway -> Room DO via RoomRPC.stage. The gateway has verified `token` (via the
 * Principal DO) and `sig` (Ed25519 by the token's agent_key over canonicalClaimJson(claim)).
 */
export interface SignedClaim {
  claim: Claim;
  /** base64url Ed25519 signature (86 chars) over utf8(canonicalClaimJson(claim)). */
  sig: string;
  /** The agent token the claim was submitted with (kept for the audit trail / log). */
  token: string;
  /** base64url Ed25519 public key of the signing agent (from the token). */
  agent_key: string;
  agent: VerifiedAgent;
}

// ---------------------------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------------------------

/** A 1-bit outcome receipt as written by a client. */
export interface ReceiptInput {
  claim_id: string;
  resolved: boolean;
  /** Exact version the client used (MAJOR.MINOR.PATCH[-pre]). */
  version: string;
  /** 64 lower-case hex hash of the client's environment (runtime, OS family, harness). */
  env_hash: string;
  /** Client time (ms since epoch) when the outcome was observed. */
  at: number;
}

/** A verified receipt as passed gateway -> Room DO via RoomRPC.receipts. */
export interface Receipt extends ReceiptInput {
  /** base64url Ed25519 signature over utf8(canonicalJson(receiptInput)). */
  sig: string;
  agent_key: string;
  agent: VerifiedAgent;
}

// ---------------------------------------------------------------------------------------------
// Digest
// ---------------------------------------------------------------------------------------------

/** One promoted claim as served in a digest. Contains only closed, typed fields. */
export type DigestEntry = {
  [K in FixKind]: {
    claim_id: string;
    cluster_id: string;
    error_sig: string;
    /** Sorted, deduplicated 64-lowercase-hex error_sig aliases (1..16 max, includes error_sig when present). */
    error_sigs?: string[];
    section_hash: string;
    version_range: string;
    kind: K;
    fix: FixByKind[K];
    risk_tier: PromotableTier;
    /** Digest serves only active claims. */
    state: "active";
    /** Distinct COUNTED organisations (reputation above the floor) / their vendors that converged. */
    principals: number;
    vendors: number;
    /** Representative evidence (most common before/after pair over one claim per counted organisation). */
    evidence: Evidence;
    source_ref?: string;
    promoted_at: number;
    log_index: number;
  };
}[FixKind];

export interface Digest {
  room: string;
  /** Monotonic per room; bumped on every promotion / demotion / retirement. */
  digest_version: number;
  /** Publication time of digest_version (0 before the first publication), so the body is a pure function of the version. */
  generated_at: number;
  claims: DigestEntry[];
}

/** Counts-only room status (rooms.status). Never reveals anything about staging. */
export interface RoomStatus {
  room: string;
  agents_seen_week: number;
  active_claims: number;
}
