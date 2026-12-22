import { env } from "cloudflare:workers";
import { type Claim, generateKeyPair, type ReceiptInput, signClaim, signReceipt } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { verifyClaimSubmission, verifyReceiptBatch, verifyToken } from "../../src/crypto";
import { freshOrg, mintToken, op, stubFor, verifyOrg } from "./helpers";

const claim: Claim = {
  claim_id: "clm_01JABCDEFGHJKMNPQRSTVWXYZ0",
  room: "web:docs.acme.dev/quickstart",
  section_hash: "a".repeat(64),
  version_range: ">=5.0.0 <6",
  error_sig: "b".repeat(64),
  error_norm: "http 400 missing_header idempotency-key post /v2/charge",
  kind: "add_header",
  fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
  evidence: { before_status: 400, after_status: 200 },
  risk_tier: 1,
};

async function agentSetup() {
  const org = freshOrg();
  const orgKey = await verifyOrg(org);
  const agent = await generateKeyPair();
  const token = await mintToken(org, orgKey, agent.publicKey);
  return { org, agent, token };
}

describe("server crypto helpers", () => {
  it("verifyToken routes to the right Principal DO", async () => {
    const { org, agent, token } = await agentSetup();
    const vt = await verifyToken(env, token);
    expect(vt?.agent).toEqual({ org, harness: "claude-code", vendor: "anthropic" });
    expect(vt?.agentKey).toBe(agent.publicKey);
    expect(await verifyToken(env, "nope")).toBeNull();
  });

  it("claim submission -> SignedClaim; tamper and revocation fail", async () => {
    const { org, agent, token } = await agentSetup();
    const sig = await signClaim(claim, agent.privateKey);
    const sc = await verifyClaimSubmission(env, token, claim, sig);
    expect(sc).toEqual({ claim, sig, token, agent_key: agent.publicKey, agent: { org, harness: "claude-code", vendor: "anthropic" } });

    expect(await verifyClaimSubmission(env, token, { ...claim, version_range: ">=4.0.0 <6" }, sig)).toBeNull();
    const otherAgent = await generateKeyPair();
    expect(await verifyClaimSubmission(env, token, claim, await signClaim(claim, otherAgent.privateKey))).toBeNull();

    await stubFor(org).revokeAgent(agent.publicKey, op());
    expect(await verifyClaimSubmission(env, token, claim, sig)).toBeNull();
  });

  it("receipts: batch", async () => {
    const { org, agent, token } = await agentSetup();
    const r: ReceiptInput = { claim_id: claim.claim_id, resolved: true, version: "5.1.0", env_hash: "c".repeat(64), at: Date.now() };
    const sig = await signReceipt(r, agent.privateKey);

    const bad = { receipt: { ...r, resolved: false }, sig };
    const batch = await verifyReceiptBatch(env, token, [{ receipt: r, sig }, bad]);
    expect(batch?.receipts).toEqual([{ ...r, sig, agent_key: agent.publicKey, agent: { org, harness: "claude-code", vendor: "anthropic" } }]);
    expect(batch?.rejected).toBe(1);
    expect(await verifyReceiptBatch(env, "bad.token", [{ receipt: r, sig }])).toBeNull();
  });
});
