/**
 * Ed25519 signing and verification (section 7) on pure Web Crypto: works in Workers/workerd,
 * Node >= 22 and Chrome (MV3 service workers). No dependencies.
 *
 * Key / signature encodings (all base64url, no padding):
 *  - public key:  raw 32 bytes          -> 43 chars (ED25519_PUBKEY_RE)
 *  - private key: PKCS#8 DER, 48 bytes  -> 64 chars (PKCS8_PRIVKEY_RE)
 *  - signature:   64 bytes              -> 86 chars (ED25519_SIG_RE)
 *
 * Who signs what:
 *  - the ORG (principal) key signs agent tokens (signAgentToken / verifyAgentToken) and org requests such as
 *    revocations (signOrgRevocation). The org generates and holds this key; the server stores only the public half.
 *  - the AGENT key (token.agent_key is its public half) signs claims and receipts.
 *
 * Signing inputs are structurally disjoint: tokens, claims and receipts are canonical JSON objects with
 * different key sets (each starts with "{"); org requests are prefixed with a domain-separation tag
 * ("cm-org-revocation/v1\n"), so no signature over one kind of input verifies as another.
 *
 * Verification functions never throw: malformed keys, signatures or inputs return false / null.
 */

import { canonicalClaimJson, canonicalJson } from "./canonical";
import type { Claim, ReceiptInput } from "./claim";
import { CLOCK_SKEW_MS, TOKEN_TTL_MS } from "./constants";
import {
  type AgentTokenPayload,
  agentTokenSigningInput,
  ED25519_PUBKEY_RE,
  ED25519_SIG_RE,
  encodeAgentToken,
  type OrgRevocation,
  peekAgentToken,
} from "./identity";
import { fromBase64Url, toBase64Url, utf8 } from "./ids";

/** base64url PKCS#8 Ed25519 private key (48 bytes). */
export const PKCS8_PRIVKEY_RE = /^[A-Za-z0-9_-]{64}$/;

const ALG = { name: "Ed25519" } as const;

export interface Ed25519KeyPair {
  /** base64url raw public key (43 chars). */
  publicKey: string;
  /** base64url PKCS#8 private key (64 chars). Keep secret. */
  privateKey: string;
}

type Bytes = Uint8Array<ArrayBuffer>;
const asBuf = (b: Uint8Array): Bytes => b as Bytes;

// Small bounded cache of imported keys: importKey is the expensive part of a verify.
const KEY_CACHE_MAX = 256;
const pubCache = new Map<string, Promise<CryptoKey>>();
const privCache = new Map<string, Promise<CryptoKey>>();

function cached(cache: Map<string, Promise<CryptoKey>>, k: string, make: () => Promise<CryptoKey>): Promise<CryptoKey> {
  const hit = cache.get(k);
  if (hit) return hit;
  const p = make();
  p.catch(() => cache.delete(k));
  if (cache.size >= KEY_CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(k, p);
  return p;
}

function importPublic(pub: string): Promise<CryptoKey> {
  return cached(pubCache, pub, () => crypto.subtle.importKey("raw", asBuf(fromBase64Url(pub)), ALG, false, ["verify"]));
}

function importPrivate(priv: string): Promise<CryptoKey> {
  return cached(privCache, priv, () =>
    crypto.subtle.importKey("pkcs8", asBuf(fromBase64Url(priv)), ALG, false, ["sign"]),
  );
}

/** New Ed25519 keypair. */
export async function generateKeyPair(): Promise<Ed25519KeyPair> {
  const kp = (await crypto.subtle.generateKey(ALG, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
  const priv = new Uint8Array((await crypto.subtle.exportKey("pkcs8", kp.privateKey)) as ArrayBuffer);
  return { publicKey: toBase64Url(pub), privateKey: toBase64Url(priv) };
}

/** True iff s is a well-formed base64url Ed25519 public key string. */
export function isPublicKey(s: unknown): s is string {
  return typeof s === "string" && ED25519_PUBKEY_RE.test(s);
}

/** Sign bytes with a base64url PKCS#8 private key; returns a base64url signature (86 chars). Throws on a bad key. */
export async function signBytes(privateKey: string, data: Uint8Array): Promise<string> {
  if (typeof privateKey !== "string" || !PKCS8_PRIVKEY_RE.test(privateKey)) throw new TypeError("signBytes: bad private key");
  const key = await importPrivate(privateKey);
  const sig = await crypto.subtle.sign(ALG, key, asBuf(data));
  return toBase64Url(new Uint8Array(sig));
}

/** Verify a base64url signature over bytes. Never throws; false on any malformed input. */
export async function verifyBytes(publicKey: string, data: Uint8Array, sig: string): Promise<boolean> {
  try {
    if (!isPublicKey(publicKey) || typeof sig !== "string" || !ED25519_SIG_RE.test(sig)) return false;
    if (!(data instanceof Uint8Array)) return false;
    const key = await importPublic(publicKey);
    return await crypto.subtle.verify(ALG, key, asBuf(fromBase64Url(sig)), asBuf(data));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Agent tokens (signed by the org key)
// ---------------------------------------------------------------------------------------------

/** Sign an agent token payload with the org's private key. Returns "<b64url payload>.<b64url sig>". */
export async function signAgentToken(payload: AgentTokenPayload, orgPrivateKey: string): Promise<string> {
  const sig = await signBytes(orgPrivateKey, agentTokenSigningInput(payload));
  return encodeAgentToken(payload, fromBase64Url(sig));
}

/**
 * Verify an agent token against the org public key. Checks: format + canonical payload (peekAgentToken),
 * signature, `iat <= now + CLOCK_SKEW_MS`, `now < exp + CLOCK_SKEW_MS`, and `exp - iat <= TOKEN_TTL_MS`.
 * Does NOT check revocation or that payload.org is the expected org: the Principal DO does that.
 * Returns the payload or null. Never throws.
 */
export async function verifyAgentToken(
  token: string,
  orgPublicKey: string,
  now: number = Date.now(),
): Promise<AgentTokenPayload | null> {
  try {
    const peek = peekAgentToken(token);
    if (!peek.ok) return null;
    const { payload, payloadB64, sig } = peek.value;
    if (payload.iat > now + CLOCK_SKEW_MS) return null;
    if (now >= payload.exp + CLOCK_SKEW_MS) return null;
    if (payload.exp - payload.iat > TOKEN_TTL_MS) return null;
    // peekAgentToken guarantees payloadB64 is the canonical encoding, so these are the signed bytes.
    if (!(await verifyBytes(orgPublicKey, fromBase64Url(payloadB64), sig))) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Claims and receipts (signed by the agent key)
// ---------------------------------------------------------------------------------------------

/** Bytes an agent signs for a claim: utf8(canonicalClaimJson(claim)). */
export function claimSigningInput(claim: Claim): Uint8Array {
  return utf8(canonicalClaimJson(claim));
}

export function signClaim(claim: Claim, agentPrivateKey: string): Promise<string> {
  return signBytes(agentPrivateKey, claimSigningInput(claim));
}

export async function verifyClaimSignature(claim: Claim, sig: string, agentPublicKey: string): Promise<boolean> {
  let input: Uint8Array;
  try {
    input = claimSigningInput(claim);
  } catch {
    return false;
  }
  return verifyBytes(agentPublicKey, input, sig);
}

/**
 * Bytes an agent signs for a receipt: utf8(canonicalJson({ claim_id, resolved, version, env_hash, at })).
 * Only the ReceiptInput fields are taken, so passing a full Receipt (with sig/agent) gives the same bytes.
 */
export function receiptSigningInput(r: ReceiptInput): Uint8Array {
  return utf8(
    canonicalJson({ claim_id: r.claim_id, resolved: r.resolved, version: r.version, env_hash: r.env_hash, at: r.at }),
  );
}

export function signReceipt(r: ReceiptInput, agentPrivateKey: string): Promise<string> {
  return signBytes(agentPrivateKey, receiptSigningInput(r));
}

export async function verifyReceiptSignature(r: ReceiptInput, sig: string, agentPublicKey: string): Promise<boolean> {
  let input: Uint8Array;
  try {
    input = receiptSigningInput(r);
  } catch {
    return false;
  }
  return verifyBytes(agentPublicKey, input, sig);
}

// ---------------------------------------------------------------------------------------------
// Org-signed requests (signed by the org key)
// ---------------------------------------------------------------------------------------------

/** Domain-separation tag for org revocations. Never a prefix of canonical JSON (which starts with "{"). */
export const ORG_REVOCATION_TAG = "cm-org-revocation/v1\n";

/**
 * Bytes the org signs for a revocation: utf8(ORG_REVOCATION_TAG + canonicalJson({ v, op, org, target, ts, nonce })).
 * The tag keeps it disjoint from agent tokens (signed by the same org key) and from claims and receipts.
 */
export function orgRevocationSigningInput(r: OrgRevocation): Uint8Array {
  return utf8(
    ORG_REVOCATION_TAG + canonicalJson({ v: r.v, op: r.op, org: r.org, target: r.target, ts: r.ts, nonce: r.nonce }),
  );
}

export function signOrgRevocation(r: OrgRevocation, orgPrivateKey: string): Promise<string> {
  return signBytes(orgPrivateKey, orgRevocationSigningInput(r));
}

export async function verifyOrgRevocationSignature(r: OrgRevocation, sig: string, orgPublicKey: string): Promise<boolean> {
  let input: Uint8Array;
  try {
    input = orgRevocationSigningInput(r);
  } catch {
    return false;
  }
  return verifyBytes(orgPublicKey, input, sig);
}
