/**
 * Claim assembly (spec sections 4 and 5): structured fix fields + evidence + normalised error + room +
 * section_hash + version_range -> validated, secret-scanned, signed claim. Signing happens here, on the
 * device, after normalisation and redaction (the gateway never signs on anyone's behalf).
 */

import {
  isFixKind,
  MAX_EXIT_CODE,
  MIN_EXIT_CODE,
  newClaimId,
  ok,
  parseClaim,
  parseReceiptInput,
  riskTierOf,
  sha256Hex,
  canonicalJson,
  signClaim,
  signReceipt,
  type Claim,
  type Evidence,
  type KindedFix,
  type ReceiptInput,
  type Result,
} from "@cm/shared";
import { normalizeError, type ErrorInput, type NormalizeOptions } from "./errorSig";
import { checkNoSecrets } from "./secretScan";

export interface BuildClaimInput {
  /** Canonical room id (see urlKey.ts). */
  room: string;
  section_hash: string;
  version_range: string;
  /** Raw error (string or structured), normalised here. Or pass an already-normalised pair. */
  error: ErrorInput | { error_norm: string; error_sig: string };
  kind: KindedFix["kind"];
  fix: KindedFix["fix"];
  evidence: Evidence;
  source_ref?: string;
  /** Injectable for tests. */
  claim_id?: string;
  normalize?: NormalizeOptions;
}

function isNormalized(e: BuildClaimInput["error"]): e is { error_norm: string; error_sig: string } {
  return typeof e === "object" && e !== null && "error_norm" in e && "error_sig" in e;
}

/** Build and validate an unsigned claim. Never includes raw error text. */
export async function buildClaim(input: BuildClaimInput): Promise<Result<Claim>> {
  const { error_norm, error_sig } = isNormalized(input.error)
    ? input.error
    : await normalizeError(input.error, input.normalize);
  const draft: Record<string, unknown> = {
    claim_id: input.claim_id ?? newClaimId(),
    room: input.room,
    section_hash: input.section_hash,
    version_range: input.version_range,
    error_sig,
    error_norm,
    kind: input.kind,
    fix: input.fix,
    evidence: input.evidence,
    risk_tier: isFixKind(input.kind) ? riskTierOf(input.kind) : 0, // 0 fails parseClaim
  };
  if (input.source_ref !== undefined) draft.source_ref = input.source_ref;
  const parsed = parseClaim(draft);
  if (!parsed.ok) return parsed;
  const secrets = checkNoSecrets(parsed.value);
  if (!secrets.ok) return secrets;
  return parsed;
}

export interface SignedClaimBody {
  claim: Claim;
  /** base64url Ed25519 signature over canonicalClaimJson(claim): the `sig` of a StageRequestBody. */
  sig: string;
}

/** buildClaim + sign with the agent's private key (base64url PKCS#8, see @cm/shared generateKeyPair). */
export async function buildSignedClaim(input: BuildClaimInput, agentPrivateKey: string): Promise<Result<SignedClaimBody>> {
  const c = await buildClaim(input);
  if (!c.ok) return c;
  const sig = await signClaim(c.value, agentPrivateKey);
  return ok({ claim: c.value, sig });
}

// ---------------------------------------------------------------------------------------------
// Receipts and evidence helpers
// ---------------------------------------------------------------------------------------------

export interface EnvInfo {
  /** e.g. "node22", "chrome126". */
  runtime: string;
  /** OS family only, e.g. "darwin", "linux", "windows". */
  os: string;
  /** Harness name, e.g. "claude-code", "extension". */
  harness: string;
}

/** 64-hex hash of the coarse environment (never contains hostnames, users or versions of private software). */
export function envHash(env: EnvInfo): Promise<string> {
  return sha256Hex(canonicalJson({ runtime: env.runtime.toLowerCase(), os: env.os.toLowerCase(), harness: env.harness.toLowerCase() }));
}

export interface BuildReceiptInput {
  claim_id: string;
  resolved: boolean;
  /** Exact version used. */
  version: string;
  env: EnvInfo;
  /** ms since epoch; defaults to Date.now(). */
  at?: number;
}

export async function buildReceipt(input: BuildReceiptInput): Promise<Result<ReceiptInput>> {
  const r = parseReceiptInput({
    claim_id: input.claim_id,
    resolved: input.resolved,
    version: input.version,
    env_hash: await envHash(input.env),
    at: input.at ?? Date.now(),
  });
  return r.ok ? ok(r.value) : r;
}

export async function buildSignedReceipt(
  input: BuildReceiptInput,
  agentPrivateKey: string,
): Promise<Result<{ receipt: ReceiptInput; sig: string }>> {
  const r = await buildReceipt(input);
  if (!r.ok) return r;
  return ok({ receipt: r.value, sig: await signReceipt(r.value, agentPrivateKey) });
}

/**
 * Map a CLI exit code to the HTTP-like status used in Evidence: 0 -> 200, 2 (usage error) -> 400,
 * 126/127 (not executable / not found) -> 404, anything else -> 500.
 */
export function statusFromExitCode(code: number): number {
  if (code === 0) return 200;
  if (code === 2) return 400;
  if (code === 126 || code === 127) return 404;
  return 500;
}

export function evidenceFromExitCodes(before: number, after: number): Evidence {
  return {
    before_status: statusFromExitCode(before),
    after_status: statusFromExitCode(after),
    ...(Number.isInteger(before) && before >= MIN_EXIT_CODE && before <= MAX_EXIT_CODE ? { before_exit_code: before } : {}),
    ...(Number.isInteger(after) && after >= MIN_EXIT_CODE && after <= MAX_EXIT_CODE ? { after_exit_code: after } : {}),
  };
}

