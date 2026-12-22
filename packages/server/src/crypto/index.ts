/**
 * Server-side signature helpers (section 7). Owned by T3.
 *
 * Primitives live in @cm/shared (sign.ts) so clients sign exactly the bytes the server verifies; this
 * module re-exports them and adds checks that need the Principal DO (org public key + revocation).
 * Org keys are held by the orgs themselves; the server only ever verifies with their public halves.
 *
 * These helpers check authenticity only. Validate shapes first with the @cm/shared parsers
 * (parseStageRequest / parseReceiptsRequest), and charge quota separately (PrincipalRPC.chargeQuota).
 */

import {
  type AgentTokenPayload,
  type Claim,
  peekAgentToken,
  principalName,
  type Receipt,
  type ReceiptInput,
  type SignedClaim,
  type VerifiedAgent,
  verifyClaimSignature,
  verifyReceiptSignature,
} from "@cm/shared";
import type { Env } from "../env";
import type { PrincipalDO } from "../principal/PrincipalDO";

export {
  claimSigningInput,
  orgRevocationSigningInput,
  type Ed25519KeyPair,
  generateKeyPair,
  isPublicKey,
  PKCS8_PRIVKEY_RE,
  receiptSigningInput,
  signAgentToken,
  signBytes,
  signClaim,
  signReceipt,
  verifyAgentToken,
  verifyBytes,
  verifyClaimSignature,
  verifyOrgRevocationSignature,
  verifyReceiptSignature,
} from "@cm/shared";

/** Stub for an org's Principal DO. */
export function principalStub(env: Pick<Env, "PRINCIPAL">, org: string): DurableObjectStub<PrincipalDO> {
  return env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(org)));
}

export interface VerifiedToken {
  agent: VerifiedAgent;
  /** The agent's Ed25519 public key (signs claims and receipts). */
  agentKey: string;
  payload: AgentTokenPayload;
}

/**
 * Verify an agent token: route by its (unverified) org to `principal:<org>`, which checks the org
 * signature, iat/exp with skew, and that the agent key is known and not revoked. Null on any failure.
 */
export async function verifyToken(env: Pick<Env, "PRINCIPAL">, token: string): Promise<VerifiedToken | null> {
  const peek = peekAgentToken(token);
  if (!peek.ok) return null;
  const { payload } = peek.value;
  const agent = await principalStub(env, payload.org).verifyAgent(token);
  if (!agent || agent.org !== payload.org) return null;
  return { agent: { org: agent.org, harness: agent.harness, vendor: agent.vendor }, agentKey: payload.agent_key, payload };
}

/**
 * Verify a stage submission ({claim, sig} + bearer token) and assemble the SignedClaim to pass to
 * RoomRPC.stage. Null if the token or the agent signature does not verify.
 */
export async function verifyClaimSubmission(
  env: Pick<Env, "PRINCIPAL">,
  token: string,
  claim: Claim,
  sig: string,
): Promise<SignedClaim | null> {
  const vt = await verifyToken(env, token);
  if (!vt) return null;
  if (!(await verifyClaimSignature(claim, sig, vt.agentKey))) return null;
  return { claim, sig, token, agent_key: vt.agentKey, agent: vt.agent };
}

/**
 * Verify a receipts request body ({receipt, sig}[]) with ONE Principal DO round trip.
 * Returns null if the token fails; otherwise the valid receipts plus how many signatures were rejected.
 */
export async function verifyReceiptBatch(
  env: Pick<Env, "PRINCIPAL">,
  token: string,
  items: readonly { receipt: ReceiptInput; sig: string }[],
): Promise<{ receipts: Receipt[]; rejected: number } | null> {
  const vt = await verifyToken(env, token);
  if (!vt) return null;
  const out = await Promise.all(items.map((it) => receiptFor(vt, it.sig, it.receipt)));
  const receipts = out.filter((r): r is Receipt => r !== null);
  return { receipts, rejected: out.length - receipts.length };
}

async function receiptFor(vt: VerifiedToken, sig: string, r: ReceiptInput): Promise<Receipt | null> {
  if (!(await verifyReceiptSignature(r, sig, vt.agentKey))) return null;
  return {
    claim_id: r.claim_id,
    resolved: r.resolved,
    version: r.version,
    env_hash: r.env_hash,
    at: r.at,
    sig,
    agent_key: vt.agentKey,
    agent: vt.agent,
  };
}
