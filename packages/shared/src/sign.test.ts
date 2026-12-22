import { describe, expect, it } from "vitest";
import type { Claim, ReceiptInput } from "./claim";
import { CLOCK_SKEW_MS, TOKEN_TTL_MS } from "./constants";
import {
  AGENT_TOKEN_RE,
  type AgentTokenPayload,
  ED25519_PUBKEY_RE,
  ED25519_SIG_RE,
  ORG_REVOKE_ALL,
  type OrgRevocation,
  peekAgentToken,
} from "./identity";
import { fromBase64Url, toBase64Url, utf8 } from "./ids";
import {
  claimSigningInput,
  generateKeyPair,
  ORG_REVOCATION_TAG,
  orgRevocationSigningInput,
  PKCS8_PRIVKEY_RE,
  receiptSigningInput,
  signAgentToken,
  signBytes,
  signClaim,
  signOrgRevocation,
  signReceipt,
  verifyAgentToken,
  verifyBytes,
  verifyClaimSignature,
  verifyOrgRevocationSignature,
  verifyReceiptSignature,
} from "./sign";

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
  source_ref: "/changelog#v5",
};

const receipt: ReceiptInput = {
  claim_id: claim.claim_id,
  resolved: true,
  version: "5.1.0",
  env_hash: "c".repeat(64),
  at: 1_800_000_000_000,
};

function flipChar(s: string, i: number): string {
  const c = s[i] === "A" ? "B" : "A";
  return s.slice(0, i) + c + s.slice(i + 1);
}

describe("keys and raw signatures", () => {
  it("formats match identity.ts regexes", async () => {
    const kp = await generateKeyPair();
    expect(kp.publicKey).toMatch(ED25519_PUBKEY_RE);
    expect(kp.privateKey).toMatch(PKCS8_PRIVKEY_RE);
    const sig = await signBytes(kp.privateKey, utf8("hello"));
    expect(sig).toMatch(ED25519_SIG_RE);
  });

  it("round-trips and rejects tampering", async () => {
    const kp = await generateKeyPair();
    const other = await generateKeyPair();
    const data = utf8("hello world");
    const sig = await signBytes(kp.privateKey, data);
    expect(await verifyBytes(kp.publicKey, data, sig)).toBe(true);
    expect(await verifyBytes(kp.publicKey, utf8("hello worle"), sig)).toBe(false);
    expect(await verifyBytes(other.publicKey, data, sig)).toBe(false);
    const sigBytes = fromBase64Url(sig);
    sigBytes[10] = sigBytes[10]! ^ 1;
    expect(await verifyBytes(kp.publicKey, data, toBase64Url(sigBytes))).toBe(false);
  });

  it("verifyBytes never throws on malformed input", async () => {
    const kp = await generateKeyPair();
    const data = utf8("x");
    const sig = await signBytes(kp.privateKey, data);
    expect(await verifyBytes("short", data, sig)).toBe(false);
    expect(await verifyBytes(kp.publicKey, data, "nope")).toBe(false);
    expect(await verifyBytes(kp.publicKey, data, "!".repeat(86))).toBe(false);
    expect(await verifyBytes(undefined as never, data, sig)).toBe(false);
    expect(await verifyBytes(kp.publicKey, "x" as never, sig)).toBe(false);
    // 43 chars but not a valid curve point is still just false.
    expect(await verifyBytes("_".repeat(43), data, sig)).toBe(false);
  });

  it("signBytes rejects a malformed private key", async () => {
    await expect(signBytes("abc", utf8("x"))).rejects.toThrow();
  });
});

describe("agent tokens", () => {
  const now = 1_800_000_000_000;
  async function setup(over: Partial<AgentTokenPayload> = {}) {
    const org = await generateKeyPair();
    const agent = await generateKeyPair();
    const payload: AgentTokenPayload = {
      v: 1,
      org: "dns:acme.dev",
      agent_key: agent.publicKey,
      harness: "claude-code",
      vendor: "anthropic",
      iat: now,
      exp: now + TOKEN_TTL_MS,
      ...over,
    };
    const token = await signAgentToken(payload, org.privateKey);
    return { org, agent, payload, token };
  }

  it("round-trips and matches AGENT_TOKEN_RE / peekAgentToken", async () => {
    const { org, payload, token } = await setup();
    expect(token).toMatch(AGENT_TOKEN_RE);
    expect(peekAgentToken(token).ok).toBe(true);
    expect(await verifyAgentToken(token, org.publicKey, now + 1000)).toEqual(payload);
  });

  it("rejects wrong key and tampered payload or signature", async () => {
    const { org, token } = await setup();
    const other = await generateKeyPair();
    expect(await verifyAgentToken(token, other.publicKey, now)).toBeNull();
    const [p, s] = token.split(".") as [string, string];
    expect(await verifyAgentToken(p + "." + flipChar(s, 5), org.publicKey, now)).toBeNull();
    // Re-encode a modified payload with the original signature.
    const forged = JSON.parse(new TextDecoder().decode(fromBase64Url(p)));
    forged.org = "dns:evil.dev";
    const { canonicalJson } = await import("./canonical");
    expect(await verifyAgentToken(toBase64Url(utf8(canonicalJson(forged))) + "." + s, org.publicKey, now)).toBeNull();
    expect(await verifyAgentToken("garbage", org.publicKey, now)).toBeNull();
    expect(await verifyAgentToken(42 as never, org.publicKey, now)).toBeNull();
  });

  it("enforces expiry and clock skew", async () => {
    const { org, token, payload } = await setup();
    expect(await verifyAgentToken(token, org.publicKey, payload.exp - 1)).not.toBeNull();
    expect(await verifyAgentToken(token, org.publicKey, payload.exp + CLOCK_SKEW_MS - 1)).not.toBeNull();
    expect(await verifyAgentToken(token, org.publicKey, payload.exp + CLOCK_SKEW_MS)).toBeNull();
    // Issued in the future beyond skew.
    expect(await verifyAgentToken(token, org.publicKey, now - CLOCK_SKEW_MS)).not.toBeNull();
    expect(await verifyAgentToken(token, org.publicKey, now - CLOCK_SKEW_MS - 1)).toBeNull();
  });

  it("rejects tokens whose lifetime exceeds TOKEN_TTL_MS", async () => {
    const { org, token } = await setup({ exp: now + TOKEN_TTL_MS + 1 });
    expect(await verifyAgentToken(token, org.publicKey, now)).toBeNull();
  });
});

describe("claims and receipts", () => {
  it("claim signatures round-trip and bind every field", async () => {
    const kp = await generateKeyPair();
    const sig = await signClaim(claim, kp.privateKey);
    expect(sig).toMatch(ED25519_SIG_RE);
    expect(await verifyClaimSignature(claim, sig, kp.publicKey)).toBe(true);
    // Key order does not matter (canonical JSON).
    const reordered = Object.fromEntries(Object.entries(claim).reverse()) as Claim;
    expect(await verifyClaimSignature(reordered, sig, kp.publicKey)).toBe(true);
    expect(await verifyClaimSignature({ ...claim, version_range: ">=5.0.0 <7" }, sig, kp.publicKey)).toBe(false);
    expect(
      await verifyClaimSignature(
        { ...claim, fix: { ...claim.fix, header: "X-Other" } } as Claim,
        sig,
        kp.publicKey,
      ),
    ).toBe(false);
    expect(await verifyClaimSignature(claim, sig, (await generateKeyPair()).publicKey)).toBe(false);
    expect(await verifyClaimSignature({ ...claim, risk_tier: NaN } as never, sig, kp.publicKey)).toBe(false);
    expect(new TextDecoder().decode(claimSigningInput(claim))).toContain('"claim_id":"clm_');
  });

  it("receipt signatures round-trip, ignore extra fields, reject tampering", async () => {
    const kp = await generateKeyPair();
    const sig = await signReceipt(receipt, kp.privateKey);
    expect(await verifyReceiptSignature(receipt, sig, kp.publicKey)).toBe(true);
    const full = { ...receipt, sig, agent_key: kp.publicKey, agent: { org: "gh:acme", harness: "x", vendor: "y" } };
    expect(receiptSigningInput(full)).toEqual(receiptSigningInput(receipt));
    expect(await verifyReceiptSignature(full, sig, kp.publicKey)).toBe(true);
    expect(await verifyReceiptSignature({ ...receipt, resolved: false }, sig, kp.publicKey)).toBe(false);
    expect(await verifyReceiptSignature({ ...receipt, at: receipt.at + 1 }, sig, kp.publicKey)).toBe(false);
  });
});

describe("org revocations", () => {
  const rev: OrgRevocation = {
    v: 1,
    op: "revoke",
    org: "dns:acme.dev",
    target: toBase64Url(new Uint8Array(32).fill(5)),
    ts: 1_800_000_000_000,
    nonce: toBase64Url(new Uint8Array(16).fill(2)),
  };
  it("round-trips and rejects tampering or a different key", async () => {
    const org = await generateKeyPair();
    const sig = await signOrgRevocation(rev, org.privateKey);
    expect(await verifyOrgRevocationSignature(rev, sig, org.publicKey)).toBe(true);
    expect(await verifyOrgRevocationSignature({ ...rev, target: ORG_REVOKE_ALL }, sig, org.publicKey)).toBe(false);
    expect(await verifyOrgRevocationSignature({ ...rev, ts: rev.ts + 1 }, sig, org.publicKey)).toBe(false);
    expect(await verifyOrgRevocationSignature(rev, sig, (await generateKeyPair()).publicKey)).toBe(false);
  });
  it("signing input is disjoint from token, claim and receipt inputs", async () => {
    const input = new TextDecoder().decode(orgRevocationSigningInput(rev));
    expect(input.startsWith(ORG_REVOCATION_TAG)).toBe(true);
    for (const other of [claimSigningInput(claim), receiptSigningInput(receipt)])
      expect(new TextDecoder().decode(other).startsWith("{")).toBe(true);
    // An org signature over a revocation never verifies as an agent token signed by the same org key.
    const org = await generateKeyPair();
    const sig = await signOrgRevocation(rev, org.privateKey);
    const payloadB64 = toBase64Url(orgRevocationSigningInput(rev));
    expect(await verifyAgentToken(`${payloadB64}.${sig}`, org.publicKey)).toBeNull();
  });
});
