import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical";
import {
  type AgentTokenPayload,
  encodeAgentToken,
  logShardName,
  ORG_ID_RE,
  ORG_REVOKE_ALL,
  orgKeyChallengeValue,
  parseOrgRevocationRequest,
  peekAgentToken,
  principalName,
} from "./identity";
import { toBase64Url, utf8 } from "./ids";

const payload: AgentTokenPayload = {
  v: 1,
  org: "dns:acme.dev",
  agent_key: toBase64Url(new Uint8Array(32).fill(7)),
  harness: "claude-code",
  vendor: "anthropic",
  iat: 1_800_000_000_000,
  exp: 1_800_086_400_000,
};
const sig = new Uint8Array(64).fill(1);

describe("agent tokens", () => {
  it("encode / peek round-trip", () => {
    const t = encodeAgentToken(payload, sig);
    const r = peekAgentToken(t);
    expect(r.ok && r.value.payload).toEqual(payload);
    expect(r.ok && r.value.sig).toBe(toBase64Url(sig));
  });
  it("rejects malformed tokens", () => {
    expect(peekAgentToken("x").ok).toBe(false);
    expect(peekAgentToken(42).ok).toBe(false);
    const extra = toBase64Url(utf8(canonicalJson({ ...payload, admin: true }))) + "." + toBase64Url(sig);
    expect(peekAgentToken(extra).ok).toBe(false);
    const badOrg = encodeAgentToken({ ...payload, org: "acme" }, sig);
    expect(peekAgentToken(badOrg).ok).toBe(false);
    // Same payload, non-canonical key order -> rejected.
    const reordered = toBase64Url(utf8(JSON.stringify(payload))) + "." + toBase64Url(sig);
    expect(peekAgentToken(reordered).ok).toBe(false);
    const expired = encodeAgentToken({ ...payload, exp: payload.iat }, sig);
    expect(peekAgentToken(expired).ok).toBe(false);
  });
  it("org ids and DO names", () => {
    for (const o of ["dns:acme.dev", "gh:acme", "gh:a-b"]) expect(ORG_ID_RE.test(o), o).toBe(true);
    for (const o of ["acme.dev", "dns:localhost", "gh:-x", "gh:", "dns:ACME.dev"]) expect(ORG_ID_RE.test(o), o).toBe(false);
    expect(principalName("gh:acme")).toBe("principal:gh:acme");
    expect(logShardName()).toBe("log:0");
  });
});

describe("org-held keys", () => {
  const pk = toBase64Url(new Uint8Array(32).fill(3));
  const pk2 = toBase64Url(new Uint8Array(32).fill(4));
  const nonce = toBase64Url(new Uint8Array(24).fill(9));
  it("challenge value commits to org, pubkey and nonce", async () => {
    const v = await orgKeyChallengeValue("dns:acme.dev", pk, nonce);
    expect(v).toMatch(/^cm-verify=[A-Za-z0-9_-]{43}$/);
    expect(await orgKeyChallengeValue("dns:acme.dev", pk, nonce)).toBe(v);
    expect(await orgKeyChallengeValue("dns:acme.dev", pk2, nonce)).not.toBe(v);
    expect(await orgKeyChallengeValue("dns:evil.dev", pk, nonce)).not.toBe(v);
    expect(await orgKeyChallengeValue("dns:acme.dev", pk, nonce + "x")).not.toBe(v);
  });
  it("parses org revocation requests strictly", () => {
    const revocation = { v: 1, op: "revoke", org: "dns:acme.dev", target: pk, ts: 1_800_000_000_000, nonce };
    const sig = toBase64Url(new Uint8Array(64).fill(1));
    expect(parseOrgRevocationRequest({ revocation, sig }).ok).toBe(true);
    expect(parseOrgRevocationRequest({ revocation: { ...revocation, target: ORG_REVOKE_ALL }, sig }).ok).toBe(true);
    for (const bad of [
      null,
      { revocation, sig, extra: 1 },
      { revocation: { ...revocation, admin: true }, sig },
      { revocation: { ...revocation, target: "x" }, sig },
      { revocation: { ...revocation, op: "mint" }, sig },
      { revocation: { ...revocation, org: "acme" }, sig },
      { revocation: { ...revocation, ts: 1.5 }, sig },
      { revocation: { ...revocation, nonce: "short" }, sig },
      { revocation, sig: "nope" },
    ])
      expect(parseOrgRevocationRequest(bad).ok).toBe(false);
  });
});
