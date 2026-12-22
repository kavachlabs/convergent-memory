/**
 * Identity formats (section 7): org ids, agent tokens, Durable Object names.
 * Signature *verification* lives in packages/server/src/crypto (T3); this file only defines formats
 * and an unverified decoder used for routing a token to its Principal DO.
 */

import { canonicalJson } from "./canonical";
import { fromBase64Url, sha256, toBase64Url, utf8 } from "./ids";
import { err, ok, type Result } from "./result";

/** Organisation id: "dns:<domain>" (DNS TXT verified) or "gh:<org>" (GitHub org verified). */
export const ORG_ID_RE = /^(?:dns:(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+|gh:[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)$/;
/** Harness ("claude-code", "cursor", "codex", "claude-in-chrome", ...) and model vendor ("anthropic", ...). */
export const HARNESS_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const VENDOR_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** Trust cluster id assigned by reputation graph clustering. */
export const TRUST_CLUSTER_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
/** base64url Ed25519 public key (32 bytes). */
export const ED25519_PUBKEY_RE = /^[A-Za-z0-9_-]{43}$/;
/** base64url Ed25519 signature (64 bytes). */
export const ED25519_SIG_RE = /^[A-Za-z0-9_-]{86}$/;
/** Agent token: base64url(canonicalJson(payload)) "." base64url(sig). */
export const AGENT_TOKEN_RE = /^[A-Za-z0-9_-]{16,1400}\.[A-Za-z0-9_-]{86}$/;
export const MAX_TOKEN_LENGTH = 1500;

export type VerificationMethod = "dns_txt" | "github_org";

/** Payload of a principal-signed agent token (TTL 24h, see TOKEN_TTL_MS). */
export interface AgentTokenPayload {
  v: 1;
  org: string;
  /** base64url Ed25519 public key of the agent; claims and receipts are signed with its private key. */
  agent_key: string;
  harness: string;
  vendor: string;
  /** Issued-at / expiry, ms since epoch. */
  iat: number;
  exp: number;
}

/** The exact bytes the principal signs for a token: utf8(canonicalJson(payload)). */
export function agentTokenSigningInput(p: AgentTokenPayload): Uint8Array {
  return utf8(canonicalJson(p));
}

/** Assemble a token from a payload and a principal signature (bytes). */
export function encodeAgentToken(p: AgentTokenPayload, sig: Uint8Array): string {
  return toBase64Url(agentTokenSigningInput(p)) + "." + toBase64Url(sig);
}

const PAYLOAD_KEYS = ["agent_key", "exp", "harness", "iat", "org", "v", "vendor"];

/**
 * Decode a token WITHOUT verifying its signature, expiry or revocation. Use only to route the token to
 * `principal:<org>`; PrincipalRPC.verifyAgent is the authority.
 */
export function peekAgentToken(token: unknown): Result<{ payload: AgentTokenPayload; payloadB64: string; sig: string }> {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH || !AGENT_TOKEN_RE.test(token))
    return err("bad_format", "token", "malformed token");
  const [payloadB64, sig] = token.split(".") as [string, string];
  let obj: unknown;
  try {
    obj = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  } catch {
    return err("bad_json", "token", "token payload is not JSON");
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return err("not_object", "token", "bad payload");
  const o = obj as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  if (keys.length !== PAYLOAD_KEYS.length || keys.some((k, i) => k !== PAYLOAD_KEYS[i]))
    return err("unknown_field", "token", "unexpected token fields");
  if (o.v !== 1) return err("bad_format", "token.v", "unsupported token version");
  if (typeof o.org !== "string" || !ORG_ID_RE.test(o.org)) return err("bad_format", "token.org", "bad org");
  if (typeof o.agent_key !== "string" || !ED25519_PUBKEY_RE.test(o.agent_key))
    return err("bad_format", "token.agent_key", "bad agent key");
  if (typeof o.harness !== "string" || !HARNESS_RE.test(o.harness)) return err("bad_format", "token.harness", "bad harness");
  if (typeof o.vendor !== "string" || !VENDOR_RE.test(o.vendor)) return err("bad_format", "token.vendor", "bad vendor");
  if (!Number.isSafeInteger(o.iat) || !Number.isSafeInteger(o.exp) || (o.exp as number) <= (o.iat as number))
    return err("out_of_range", "token.exp", "bad iat/exp");
  // Reject non-canonical encodings so one token has exactly one spelling.
  const payload = o as unknown as AgentTokenPayload;
  if (toBase64Url(agentTokenSigningInput(payload)) !== payloadB64)
    return err("bad_format", "token", "non-canonical token payload");
  return ok({ payload, payloadB64, sig });
}

// ---------------------------------------------------------------------------------------------
// Org-held keys: verification challenges and org-signed requests
// ---------------------------------------------------------------------------------------------

/** Prefix of every verification record value (DNS TXT value / GitHub profile text). */
export const CHALLENGE_VALUE_PREFIX = "cm-verify=";
/** Challenge nonce: base64url of 16..48 random bytes. */
export const CHALLENGE_NONCE_RE = /^[A-Za-z0-9_-]{22,64}$/;

/**
 * Verification record value that commits to the org's own Ed25519 public key:
 * "cm-verify=" + base64url(SHA-256(utf8(canonicalJson({ org, pubkey, nonce })))).
 * Publishing it (DNS TXT / GitHub profile) proves the domain or GitHub owner chose `pubkey`; nobody else can
 * produce a value that binds a different key, and the server never needs the private key.
 */
export async function orgKeyChallengeValue(org: string, pubkey: string, nonce: string): Promise<string> {
  return CHALLENGE_VALUE_PREFIX + toBase64Url(await sha256(utf8(canonicalJson({ org, pubkey, nonce }))));
}

/**
 * Client-side check of a verification challenge: true iff `challenge.record_value` commits to `pubkey` for
 * `challenge.org_id` under the returned nonce. A client runs this before publishing the record, so a gateway cannot
 * get it to publish a value that binds some other key. False when the challenge carries no nonce.
 */
export async function challengeCommitsToKey(
  challenge: { org_id: string; record_value: string; nonce?: string },
  pubkey: string,
): Promise<boolean> {
  if (typeof challenge.nonce !== "string" || challenge.nonce === "") return false;
  return (await orgKeyChallengeValue(challenge.org_id, pubkey, challenge.nonce)) === challenge.record_value;
}

/** `target` of an org revocation that revokes every token issued before `ts` (org-level revocation). */
export const ORG_REVOKE_ALL = "*";
/** An org-signed request must be within this distance of the server clock (replay window). */
export const ORG_REQUEST_MAX_SKEW_MS = 5 * 60 * 1000;
/** Org request nonce: base64url of 16..32 random bytes. */
export const ORG_NONCE_RE = /^[A-Za-z0-9_-]{22,43}$/;

/**
 * Revocation signed by the org key (POST /v1/principals/revoke). `target` is an agent public key, or
 * ORG_REVOKE_ALL to reject every token with iat < ts. `ts` (ms) + `nonce` give replay protection: the server
 * accepts ts within ORG_REQUEST_MAX_SKEW_MS of its clock and each nonce once.
 */
export interface OrgRevocation {
  v: 1;
  op: "revoke";
  org: string;
  target: string;
  ts: number;
  nonce: string;
}

/** POST /v1/principals/revoke body. */
export interface OrgRevocationRequestBody {
  revocation: OrgRevocation;
  /** Org-key signature over orgRevocationSigningInput(revocation) (shared/sign.ts). */
  sig: string;
}

const REVOCATION_KEYS = ["nonce", "op", "org", "target", "ts", "v"];

/** Strict parser for a revocation request body. Never echoes input. */
export function parseOrgRevocationRequest(input: unknown): Result<OrgRevocationRequestBody> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return err("not_object", "", "expected an object");
  const o = input as Record<string, unknown>;
  const top = Object.keys(o).sort();
  if (top.length !== 2 || top[0] !== "revocation" || top[1] !== "sig") return err("unknown_field", "", "expected {revocation, sig}");
  if (typeof o.sig !== "string" || !ED25519_SIG_RE.test(o.sig)) return err("bad_format", "sig", "bad signature");
  const r = o.revocation;
  if (typeof r !== "object" || r === null || Array.isArray(r)) return err("not_object", "revocation", "expected an object");
  const rv = r as Record<string, unknown>;
  const keys = Object.keys(rv).sort();
  if (keys.length !== REVOCATION_KEYS.length || keys.some((k, i) => k !== REVOCATION_KEYS[i]))
    return err("unknown_field", "revocation", "unexpected revocation fields");
  if (rv.v !== 1) return err("bad_format", "revocation.v", "unsupported version");
  if (rv.op !== "revoke") return err("bad_format", "revocation.op", "unsupported op");
  if (typeof rv.org !== "string" || !ORG_ID_RE.test(rv.org)) return err("bad_format", "revocation.org", "bad org");
  if (typeof rv.target !== "string" || !(rv.target === ORG_REVOKE_ALL || ED25519_PUBKEY_RE.test(rv.target)))
    return err("bad_format", "revocation.target", "bad target");
  if (!Number.isSafeInteger(rv.ts) || (rv.ts as number) <= 0) return err("out_of_range", "revocation.ts", "bad ts");
  if (typeof rv.nonce !== "string" || !ORG_NONCE_RE.test(rv.nonce)) return err("bad_format", "revocation.nonce", "bad nonce");
  return ok({ revocation: rv as unknown as OrgRevocation, sig: o.sig });
}

/** Durable Object names (for idFromName). */
export function principalName(orgId: string): string {
  return "principal:" + orgId;
}
/** v1 runs a single log shard. */
export const LOG_SHARDS = 1;
export function logShardName(shard = 0): string {
  return "log:" + shard;
}
/** Shard for a room's events (always 0 in v1). */
export function logShardFor(_roomId: string): number {
  return 0;
}
