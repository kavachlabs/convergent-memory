import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  generateKeyPair,
  ORG_REVOKE_ALL,
  orgKeyChallengeValue,
  parseOrgRevocationRequest,
  peekAgentToken,
  TOKEN_TTL_MS,
  verifyAgentToken,
  verifyOrgRevocationSignature,
} from "@cm/shared";
import { buildRevocation, keygen, loadOrgKey, loadVerifyKey, mintAgentToken, nextKeyPath, prevKeyPath, promoteNextKey, rotationPrevNotice, submitRevocation, verifyComplete, verifyStart } from "./org";

const tmp = async () => join(await mkdtemp(join(tmpdir(), "cm-org-")), "cfg", "org.key.json");

describe("cm-org keygen", () => {
  it("writes the org key 0600 in a 0700 dir and refuses to overwrite without --force", async () => {
    const path = await tmp();
    const k = await keygen(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(path, ".."))).mode & 0o777).toBe(0o700);
    expect(await loadOrgKey(path)).toEqual(k);
    await expect(keygen(path)).rejects.toThrow(/already exists/);
    const k2 = await keygen(path, { force: true });
    expect(k2.publicKey).not.toBe(k.publicKey);
    expect(await loadOrgKey(path)).toEqual(k); // N12: the active key is untouched until rotation completes
  });
  it("loadOrgKey reports a missing key", async () => {
    await expect(loadOrgKey(await tmp())).rejects.toThrow(/cm-org keygen/);
  });
});

describe("cm-org mint", () => {
  it("signs a 24 h AgentTokenPayload that verifies with the org public key", async () => {
    const key = await keygen(await tmp());
    const agent = await generateKeyPair();
    const now = 1_800_000_000_000;
    const { token, payload } = await mintAgentToken(key, { org: "dns:acme.dev", agentKey: agent.publicKey, harness: "claude-code", vendor: "anthropic", now });
    expect(payload).toEqual({ v: 1, org: "dns:acme.dev", agent_key: agent.publicKey, harness: "claude-code", vendor: "anthropic", iat: now, exp: now + TOKEN_TTL_MS });
    expect(peekAgentToken(token).ok).toBe(true);
    expect(await verifyAgentToken(token, key.publicKey, now + 1000)).toEqual(payload);
    expect(await verifyAgentToken(token, agent.publicKey, now + 1000)).toBeNull();
  });
  it("validates inputs and caps the TTL at 24 h", async () => {
    const key = await keygen(await tmp());
    const agentKey = (await generateKeyPair()).publicKey;
    const base = { org: "dns:acme.dev", agentKey, harness: "codex", vendor: "openai" };
    await expect(mintAgentToken(key, { ...base, org: "acme" })).rejects.toThrow();
    await expect(mintAgentToken(key, { ...base, agentKey: "x" })).rejects.toThrow();
    await expect(mintAgentToken(key, { ...base, harness: "Bad Harness" })).rejects.toThrow();
    await expect(mintAgentToken(key, { ...base, vendor: "" })).rejects.toThrow();
    await expect(mintAgentToken(key, { ...base, ttlMs: TOKEN_TTL_MS + 1 })).rejects.toThrow();
    const short = await mintAgentToken(key, { ...base, ttlMs: 60_000 });
    expect(short.payload.exp - short.payload.iat).toBe(60_000);
  });
});

describe("cm-org revoke", () => {
  it("builds an org-signed revocation the gateway parser accepts", async () => {
    const key = await keygen(await tmp());
    const agentKey = (await generateKeyPair()).publicKey;
    const body = await buildRevocation(key, { org: "gh:acme", target: agentKey, now: 1_800_000_000_000 });
    expect(parseOrgRevocationRequest(JSON.parse(JSON.stringify(body))).ok).toBe(true);
    expect(body.revocation).toMatchObject({ v: 1, op: "revoke", org: "gh:acme", target: agentKey, ts: 1_800_000_000_000 });
    expect(await verifyOrgRevocationSignature(body.revocation, body.sig, key.publicKey)).toBe(true);
    const all = await buildRevocation(key, { org: "gh:acme", target: ORG_REVOKE_ALL });
    expect(all.revocation.nonce).not.toBe(body.revocation.nonce);
    await expect(buildRevocation(key, { org: "gh:acme", target: "nope" })).rejects.toThrow();
  });
});

describe("gateway calls", () => {
  it("verify-start sends the public key only; complete and revoke hit their routes", async () => {
    const key = await keygen(await tmp());
    const calls: { url: string; body: string }[] = [];
    const nonce = "n".repeat(32);
    const value = await orgKeyChallengeValue("dns:acme.dev", key.publicKey, nonce);
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: String(init?.body) });
      if (url.endsWith("/verify"))
        return Response.json({ org_id: "dns:acme.dev", method: "dns_txt", record_name: "_cm-verify.acme.dev", record_value: value, expires_at: 1, nonce });
      if (url.endsWith("/complete")) return Response.json({ verified: true, pubkey: key.publicKey });
      return Response.json({ error: "unauthorized" }, { status: 401 });
    });
    const t = { method: "dns_txt", domain: "acme.dev" } as const;
    expect((await verifyStart(f, "https://gw.test/", t, key.publicKey)).org_id).toBe("dns:acme.dev");
    expect(calls[0]!.url).toBe("https://gw.test/v1/principals/verify");
    expect(JSON.parse(calls[0]!.body)).toEqual({ method: "dns_txt", domain: "acme.dev", pubkey: key.publicKey });
    for (const c of calls) expect(c.body).not.toContain(key.privateKey);
    expect(await verifyComplete(f, "https://gw.test", t, key.publicKey)).toEqual({ verified: true, pubkey: key.publicKey });
    expect(calls[1]!.url).toBe("https://gw.test/v1/principals/verify/complete");
    // N2: completion names the key (stateless challenges are recomputed from org + pubkey + epoch).
    expect(JSON.parse(calls[1]!.body)).toEqual({ method: "dns_txt", domain: "acme.dev", pubkey: key.publicKey });
    const body = await buildRevocation(key, { org: "dns:acme.dev", target: ORG_REVOKE_ALL });
    await expect(submitRevocation(f, "https://gw.test", body)).rejects.toThrow("gateway 401 unauthorized");
    expect(calls[2]!.url).toBe("https://gw.test/v1/principals/revoke");
    for (const c of calls) expect(c.body).not.toContain(key.privateKey);
  });
});

describe("verify-start checks the challenge commits to the org key", () => {
  const t = { method: "dns_txt", domain: "acme.dev" } as const;
  const answering = (body: unknown) => vi.fn(async () => Response.json(body));

  it("accepts a record recomputed from the nonce for our key; rejects another key's, a missing nonce, another org", async () => {
    const key = await keygen(await tmp());
    const other = await generateKeyPair();
    const nonce = "q".repeat(32);
    const base = { org_id: "dns:acme.dev", method: "dns_txt", record_name: "_cm-verify.acme.dev", expires_at: 1 };
    const good = { ...base, nonce, record_value: await orgKeyChallengeValue("dns:acme.dev", key.publicKey, nonce) };
    expect(await verifyStart(answering(good), "https://gw.test", t, key.publicKey)).toEqual(good);

    const swapped = { ...base, nonce, record_value: await orgKeyChallengeValue("dns:acme.dev", other.publicKey, nonce) };
    await expect(verifyStart(answering(swapped), "https://gw.test", t, key.publicKey)).rejects.toThrow(/does not commit/);
    const { nonce: _n, ...noNonce } = good;
    await expect(verifyStart(answering(noNonce), "https://gw.test", t, key.publicKey)).rejects.toThrow(/no challenge nonce/);
    await expect(verifyStart(answering({ ...good, org_id: "dns:evil.dev" }), "https://gw.test", t, key.publicKey)).rejects.toThrow(/another org/);
  });
});

describe("cm-org keygen --force rotation (N12)", () => {
  it("keeps the old key active and writes the new one to org.key.next.json", async () => {
    const path = await tmp();
    const old = await keygen(path);
    const next = await keygen(path, { force: true });
    expect(next.pending).toBe(true);
    expect(next.publicKey).not.toBe(old.publicKey);
    expect(await loadOrgKey(path)).toEqual(old);
    expect((await stat(nextKeyPath(path))).mode & 0o777).toBe(0o600);
    expect(nextKeyPath(path)).toMatch(/org\.key\.next\.json$/);
    // the old key can still sign
    await expect(mintAgentToken(await loadOrgKey(path), { org: "dns:acme.dev", agentKey: (await generateKeyPair()).publicKey, harness: "claude-code", vendor: "anthropic" })).resolves.toBeTruthy();
    // verify-start/complete work on the pending key
    const v = await loadVerifyKey(path);
    expect(v.pending).toBe(true);
    expect(v.key.publicKey).toBe(next.publicKey);
  });
  it("swaps the new key in only when the gateway reports the new public key", async () => {
    const path = await tmp();
    const old = await keygen(path);
    const next = await keygen(path, { force: true });
    expect(await promoteNextKey(path, old.publicKey, "dns:acme.dev")).toBe(false);
    expect(await promoteNextKey(path, null)).toBe(false);
    expect((await loadOrgKey(path)).publicKey).toBe(old.publicKey);
    expect(await promoteNextKey(path, next.publicKey, "dns:acme.dev")).toBe(true);
    const now = await loadOrgKey(path);
    expect(now.publicKey).toBe(next.publicKey);
    expect(now.org).toBe("dns:acme.dev");
    await expect(stat(nextKeyPath(path))).rejects.toThrow();
    expect((await loadOrgKey(prevKeyPath(path))).publicKey).toBe(old.publicKey);
    expect(rotationPrevNotice(path)).toContain(prevKeyPath(path));
    expect((await loadVerifyKey(path)).pending).toBe(false);
  });
});
