import {
  CLOCK_SKEW_MS,
  DEFAULT_QUOTA,
  generateKeyPair,
  ORG_REVOKE_ALL,
  type OrgRevocation,
  orgKeyChallengeValue,
  signAgentToken,
  signOrgRevocation,
  toBase64Url,
  TOKEN_TTL_MS,
  TRUST_CLUSTER_RE,
  verifyAgentToken,
} from "@cm/shared";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { singletonCluster } from "@cm/shared";
import type { PrincipalDO } from "../../src/principal/PrincipalDO";
import { CHALLENGE_EPOCH_MS } from "../../src/principal/verification";
import { fakeDoh, freshOrg, inDO, mintToken, op, stubFor, verifyOrg } from "./helpers";

const sqlOf = (i: PrincipalDO) => (i as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
const nonce = () => toBase64Url(crypto.getRandomValues(new Uint8Array(16)));

describe("PrincipalDO identity", () => {
  it("learns its org from ctx.id.name", async () => {
    const org = freshOrg();
    expect(await inDO(org, (i) => i.orgId)).toBe(org);
    expect(await stubFor(org).info()).toEqual({
      org_id: org,
      verified: false,
      verified_by: null,
      verified_at: null,
      pubkey: null,
      tokens_not_before: null,
      rotated_at: null,
    });
  });

  it("new principals start at score 0 in their own cluster", async () => {
    const org = freshOrg();
    const r = await stubFor(org).reputation();
    expect(r).toEqual({ score: 0, cluster: singletonCluster(org) });
    expect(r.cluster).toMatch(TRUST_CLUSTER_RE);
    await verifyOrg(org);
    expect(await stubFor(org).reputation()).toEqual({ score: 0, cluster: singletonCluster(org) });
  });

  it("stores no private key column at all", async () => {
    const org = freshOrg();
    await verifyOrg(org);
    const cols = await inDO(org, (i) =>
      sqlOf(i).exec<{ name: string }>("PRAGMA table_info(identity)").toArray().map((r) => r.name),
    );
    expect(cols).not.toContain("privkey");
    expect(cols).toContain("pubkey");
  });
});

describe("migration from server-held keys", () => {
  it("erases the private key, unbinds the server-generated key and drops the legacy challenge table", async () => {
    const org = freshOrg();
    const legacy = await generateKeyPair();
    const id = env.PRINCIPAL.idFromName("principal:" + org);
    const stub = env.PRINCIPAL.get(id);
    // Build the old schema by hand, then re-run the constructor's migration on it.
    await runInDurableObject(stub, async (i: PrincipalDO, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE IF EXISTS identity");
      sql.exec("CREATE TABLE identity (org_id TEXT PRIMARY KEY, verified_by TEXT, verified_at INTEGER, pubkey TEXT, privkey TEXT)");
      sql.exec("INSERT INTO identity VALUES (?, 'dns_txt', 1, ?, ?)", org, legacy.publicKey, legacy.privateKey);
      sql.exec("CREATE TABLE challenge (id INTEGER PRIMARY KEY, record_value TEXT)");
      sql.exec("CREATE TABLE IF NOT EXISTS challenges (pubkey TEXT PRIMARY KEY, record_value TEXT)");
      (i as unknown as { migrate(): void }).migrate();
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(identity)").toArray().map((r) => r.name);
      expect(cols).not.toContain("privkey");
      expect(cols).toContain("tokens_not_before");
      expect(sql.exec("SELECT name FROM sqlite_master WHERE name IN ('challenge', 'challenges')").toArray()).toEqual([]);
      const info = await i.info();
      expect(info.pubkey).toBeNull();
      expect(info.verified).toBe(false);
      // Tokens signed with the old server-held key no longer verify.
      const t = await mintToken(org, legacy, (await generateKeyPair()).publicKey);
      expect(await i.verifyAgent(t)).toBeNull();
      // Running the migration again on an up-to-date schema is a no-op.
      (i as unknown as { migrate(): void }).migrate();
    });
    // The org re-verifies with its own key.
    const own = await verifyOrg(org);
    expect((await stub.info()).pubkey).toBe(own.publicKey);
  });
});

describe("verification", () => {
  it("dns_txt: the challenge value commits to the submitted key; idempotent per opId", async () => {
    const org = freshOrg("dns");
    const kp = await generateKeyPair();
    await inDO(org, async (i) => {
      const startOp = op();
      const ch = await i.startVerification("dns_txt", kp.publicKey, startOp);
      expect(ch.org_id).toBe(org);
      expect(ch.record_name).toBe("_cm-verify." + org.slice(4));
      expect(ch.record_value).toMatch(/^cm-verify=[A-Za-z0-9_-]{43}$/);
      expect(await i.startVerification("dns_txt", kp.publicKey, startOp)).toEqual(ch);
      expect(ch.record_value).not.toBe(await orgKeyChallengeValue(org, (await generateKeyPair()).publicKey, "x".repeat(32)));

      i.verifier.fetcher = fakeDoh(ch.record_name!, ["cm-verify=wrong"]);
      expect(await i.completeVerification(kp.publicKey, op())).toEqual({ verified: false, pubkey: null });

      const doh = fakeDoh(ch.record_name!, ["unrelated", ch.record_value]);
      i.verifier.fetcher = doh;
      const doneOp = op();
      const r = await i.completeVerification(kp.publicKey, doneOp);
      expect(r).toEqual({ verified: true, pubkey: kp.publicKey });
      expect(doh.calls[0]).toContain("cloudflare-dns.com/dns-query?name=_cm-verify.");
      expect(doh.calls[0]).toContain("type=TXT");
      expect(await i.completeVerification(kp.publicKey, doneOp)).toEqual(r);
      expect(await i.completeVerification(kp.publicKey, op())).toEqual(r);
      const info = await i.info();
      expect(info.verified).toBe(true);
      expect(info.verified_by).toBe("dns_txt");
      expect(info.pubkey).toBe(kp.publicKey);
    });
  });

  it("refuses a malformed public key", async () => {
    const org = freshOrg("dns");
    await inDO(org, async (i) => {
      await expect(i.startVerification("dns_txt", "not-a-key", op())).rejects.toThrow("bad_pubkey");
    });
  });

  it("dns_txt: joins split TXT character-strings", async () => {
    const org = freshOrg("dns");
    const kp = await generateKeyPair();
    await inDO(org, async (i) => {
      const ch = await i.startVerification("dns_txt", kp.publicKey, op());
      const half = ch.record_value.length >> 1;
      i.verifier.fetcher = async () =>
        Response.json({
          Status: 0,
          Answer: [{ type: 16, data: `"${ch.record_value.slice(0, half)}" "${ch.record_value.slice(half)}"` }],
        });
      expect((await i.completeVerification(kp.publicKey, op())).verified).toBe(true);
    });
  });

  it("github_org: description must contain the challenge and login must match", async () => {
    const org = freshOrg("gh");
    const kp = await generateKeyPair();
    await inDO(org, async (i) => {
      const ch = await i.startVerification("github_org", kp.publicKey, op());
      expect(ch.record_name).toBeUndefined();
      const seen: string[] = [];
      i.verifier.fetcher = async (url) => {
        seen.push(url);
        return Response.json({ login: "someone-else", type: "Organization", description: ch.record_value });
      };
      expect((await i.completeVerification(kp.publicKey, op())).verified).toBe(false);
      expect(seen[0]).toBe("https://api.github.com/orgs/" + org.slice(3));
      i.verifier.fetcher = async () => new Response("nope", { status: 404 });
      expect((await i.completeVerification(kp.publicKey, op())).verified).toBe(false);
      i.verifier.fetcher = async () => {
        throw new Error("network down");
      };
      expect((await i.completeVerification(kp.publicKey, op())).verified).toBe(false);
      i.verifier.fetcher = async () =>
        Response.json({ login: org.slice(3).toUpperCase(), type: "Organization", description: `x ${ch.record_value} y` });
      const r = await i.completeVerification(kp.publicKey, op());
      expect(r).toEqual({ verified: true, pubkey: kp.publicKey });
      expect((await i.info()).verified_by).toBe("github_org");
    });
  });

  it("rejects a method that does not fit the org id, and expired / missing challenges", async () => {
    const org = freshOrg("dns");
    const kp = await generateKeyPair();
    await inDO(org, async (i) => {
      await expect(i.startVerification("github_org", kp.publicKey, op())).rejects.toThrow("method_mismatch");
      i.verifier.fetcher = fakeDoh("_cm-verify." + org.slice(4), []);
      expect(await i.completeVerification(kp.publicKey, op())).toEqual({ verified: false, pubkey: null });
      const ch = await i.startVerification("dns_txt", kp.publicKey, op());
      i.verifier.fetcher = fakeDoh(ch.record_name!, [ch.record_value]);
      const t0 = Date.now();
      i.now = () => t0 + 73 * 60 * 60 * 1000;
      expect(await i.completeVerification(kp.publicKey, op())).toEqual({ verified: false, pubkey: null });
    });
  });

  it("uses a configurable resolver URL", async () => {
    const org = freshOrg("dns");
    const kp = await generateKeyPair();
    await inDO(org, async (i) => {
      i.verifier.dohResolverUrl = "https://doh.internal/resolve";
      const ch = await i.startVerification("dns_txt", kp.publicKey, op());
      const doh = fakeDoh(ch.record_name!, [ch.record_value]);
      i.verifier.fetcher = doh;
      expect((await i.completeVerification(kp.publicKey, op())).verified).toBe(true);
      expect(doh.calls[0]!.startsWith("https://doh.internal/resolve?name=")).toBe(true);
    });
  });
});

describe("stateless verification challenges (N2, L4)", () => {
  it("a restart for the same key in the same epoch returns the same challenge; nothing is stored", async () => {
    const org = freshOrg("dns");
    const kp = await generateKeyPair();
    await inDO(org, async (i) => {
      const a = await i.startVerification("dns_txt", kp.publicKey, op());
      const b = await i.startVerification("dns_txt", kp.publicKey, op());
      expect(b).toEqual(a);
      expect(a.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(a.expires_at).toBe((Math.floor(Date.now() / CHALLENGE_EPOCH_MS) + 2) * CHALLENGE_EPOCH_MS);
      const tables = sqlOf(i)
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('challenge', 'challenges', 'ops')")
        .toArray();
      expect(tables).toEqual([]);
    });
  });

  it("32 (or any number of) attacker starts with random keys never block the victim's start or completion", async () => {
    const org = freshOrg("dns");
    const victim = await generateKeyPair();
    await inDO(org, async (i) => {
      for (let n = 0; n < 40; n++) await i.startVerification("dns_txt", (await generateKeyPair()).publicKey, op());
      const v = await i.startVerification("dns_txt", victim.publicKey, op());
      i.verifier.fetcher = fakeDoh(v.record_name!, [v.record_value]);
      expect(await i.completeVerification(victim.publicKey, op())).toEqual({ verified: true, pubkey: victim.publicKey });
    });
  });

  it("replaying the victim's published record with another key does not bind that key", async () => {
    const org = freshOrg("dns");
    const victim = await generateKeyPair();
    const attacker = await generateKeyPair();
    await inDO(org, async (i) => {
      const v = await i.startVerification("dns_txt", victim.publicKey, op());
      const a = await i.startVerification("dns_txt", attacker.publicKey, op());
      expect(a.record_value).not.toBe(v.record_value);
      i.verifier.fetcher = fakeDoh(v.record_name!, [v.record_value]);
      expect(await i.completeVerification(attacker.publicKey, op())).toEqual({ verified: false, pubkey: null });
      expect(await i.completeVerification(victim.publicKey, op())).toEqual({ verified: true, pubkey: victim.publicKey });
      // After the victim's key is bound, the same record still binds nothing else.
      expect(await i.completeVerification(attacker.publicKey, op())).toEqual({ verified: true, pubkey: victim.publicKey });
    });
  });

  it("a value from another org, or one built with a forged nonce, never matches", async () => {
    const org = freshOrg("dns");
    const other = freshOrg("dns");
    const kp = await generateKeyPair();
    const fromOther = await stubFor(other).startVerification("dns_txt", kp.publicKey, op());
    await inDO(org, async (i) => {
      const forged = await orgKeyChallengeValue(org, kp.publicKey, "x".repeat(43));
      i.verifier.fetcher = fakeDoh("_cm-verify." + org.slice(4), [fromOther.record_value, forged]);
      expect(await i.completeVerification(kp.publicKey, op())).toEqual({ verified: false, pubkey: null });
    });
  });

  it("epoch rollover: a value from the previous epoch completes; one from two epochs ago does not", async () => {
    const org = freshOrg("dns");
    const kp = await generateKeyPair();
    await inDO(org, async (i) => {
      const t0 = Math.floor(Date.now() / CHALLENGE_EPOCH_MS) * CHALLENGE_EPOCH_MS + 1000;
      i.now = () => t0;
      const ch = await i.startVerification("dns_txt", kp.publicKey, op());
      expect(ch.expires_at).toBe(t0 - 1000 + 2 * CHALLENGE_EPOCH_MS);
      i.verifier.fetcher = fakeDoh(ch.record_name!, [ch.record_value]);
      // Two epochs later: expired.
      i.now = () => t0 + 2 * CHALLENGE_EPOCH_MS;
      expect(await i.completeVerification(kp.publicKey, op())).toEqual({ verified: false, pubkey: null });
      // The next epoch: a fresh start gives a different value, but the old one still completes.
      i.now = () => t0 + CHALLENGE_EPOCH_MS;
      const next = await i.startVerification("dns_txt", kp.publicKey, op());
      expect(next.record_value).not.toBe(ch.record_value);
      expect(await i.completeVerification(kp.publicKey, op())).toEqual({ verified: true, pubkey: kp.publicKey });
    });
  });

  it("fails closed without VERIFY_CHALLENGE_SECRET", async () => {
    const org = freshOrg("dns");
    const kp = await generateKeyPair();
    await inDO(org, async (i) => {
      const e = (i as unknown as { env: { VERIFY_CHALLENGE_SECRET?: string } }).env;
      const saved = e.VERIFY_CHALLENGE_SECRET;
      try {
        e.VERIFY_CHALLENGE_SECRET = "short";
        await expect(i.startVerification("dns_txt", kp.publicKey, op())).rejects.toThrow("verify_unavailable");
        await expect(i.completeVerification(kp.publicKey, op())).rejects.toThrow("verify_unavailable");
      } finally {
        e.VERIFY_CHALLENGE_SECRET = saved;
      }
    });
  });

  it("a key replaced by a rotation can never be re-bound from its still-published old record", async () => {
    const org = freshOrg("dns");
    const k1 = await generateKeyPair();
    const k2 = await generateKeyPair();
    await inDO(org, async (i) => {
      const c1 = await i.startVerification("dns_txt", k1.publicKey, op());
      const c2 = await i.startVerification("dns_txt", k2.publicKey, op());
      i.verifier.fetcher = fakeDoh(c1.record_name!, [c1.record_value]);
      expect((await i.completeVerification(k1.publicKey, op())).pubkey).toBe(k1.publicKey);
      i.verifier.fetcher = fakeDoh(c1.record_name!, [c1.record_value, c2.record_value]);
      expect((await i.completeVerification(k2.publicKey, op())).pubkey).toBe(k2.publicKey);
      // Whoever stole k1 cannot undo the rotation with k1's old record.
      expect(await i.completeVerification(k1.publicKey, op())).toEqual({ verified: true, pubkey: k2.publicKey });
      expect((await i.info()).pubkey).toBe(k2.publicKey);
    });
  });
});

describe("key rotation", () => {
  it("a fresh verification binds the new key; old-key tokens are rejected immediately", async () => {
    const org = freshOrg();
    const oldKey = await verifyOrg(org);
    const agent = await generateKeyPair();
    const oldToken = await mintToken(org, oldKey, agent.publicKey);
    expect(await stubFor(org).verifyAgent(oldToken)).not.toBeNull();
    const newKey = await verifyOrg(org);
    expect((await stubFor(org).info()).pubkey).toBe(newKey.publicKey);
    expect(await stubFor(org).verifyAgent(oldToken)).toBeNull();
    expect(await stubFor(org).verifyAgent(await mintToken(org, newKey, agent.publicKey))).not.toBeNull();
  });

  it("a rotation attempt that does not pass keeps the bound key", async () => {
    const org = freshOrg();
    const key = await verifyOrg(org);
    const other = await generateKeyPair();
    await inDO(org, async (i) => {
      await i.startVerification("dns_txt", other.publicKey, op());
      i.verifier.fetcher = fakeDoh("nothing", []);
      expect(await i.completeVerification(other.publicKey, op())).toEqual({ verified: true, pubkey: key.publicKey });
    });
  });
});

describe("agent tokens (minted locally by the org)", () => {
  it("verifyAgent accepts any unrevoked agent key the org signed for; token verifies offline", async () => {
    const org = freshOrg();
    const orgKey = await verifyOrg(org);
    const agent = await generateKeyPair();
    const token = await mintToken(org, orgKey, agent.publicKey);
    const payload = await verifyAgentToken(token, orgKey.publicKey);
    expect(payload!.exp - payload!.iat).toBe(TOKEN_TTL_MS);
    expect(await stubFor(org).verifyAgent(token)).toEqual({ org, harness: "claude-code", vendor: "anthropic" });
  });

  it("unverified orgs verify nothing", async () => {
    const org = freshOrg();
    const k = await generateKeyPair();
    expect(await stubFor(org).verifyAgent(await mintToken(org, k, (await generateKeyPair()).publicKey))).toBeNull();
  });

  it("rejects expired tokens, over-long TTLs and respects skew", async () => {
    const org = freshOrg();
    const orgKey = await verifyOrg(org);
    const agent = await generateKeyPair();
    const iat = Date.now();
    const token = await mintToken(org, orgKey, agent.publicKey, { harness: "codex", vendor: "openai", iat });
    await inDO(org, async (i) => {
      const exp = iat + TOKEN_TTL_MS;
      i.now = () => exp + CLOCK_SKEW_MS - 1;
      expect(await i.verifyAgent(token)).not.toBeNull();
      i.now = () => exp + CLOCK_SKEW_MS;
      expect(await i.verifyAgent(token)).toBeNull();
    });
    const long = await mintToken(org, orgKey, agent.publicKey, { ttl: TOKEN_TTL_MS + 1 });
    expect(await stubFor(org).verifyAgent(long)).toBeNull();
  });

  it("rejects tokens signed by another key or for another org", async () => {
    const org = freshOrg();
    await verifyOrg(org);
    const other = freshOrg();
    const otherKey = await verifyOrg(other);
    const agent = await generateKeyPair();
    const t = await mintToken(other, otherKey, agent.publicKey);
    expect(await stubFor(org).verifyAgent(t)).toBeNull();
    const attacker = await generateKeyPair();
    const now = Date.now();
    const forged = await signAgentToken(
      { v: 1, org, agent_key: agent.publicKey, harness: "claude-code", vendor: "anthropic", iat: now, exp: now + TOKEN_TTL_MS },
      attacker.privateKey,
    );
    expect(await stubFor(org).verifyAgent(forged)).toBeNull();
    expect(await stubFor(org).verifyAgent("garbage")).toBeNull();
  });

  it("revoked agents fail verification, including tokens minted after the revocation", async () => {
    const org = freshOrg();
    const orgKey = await verifyOrg(org);
    const p = stubFor(org);
    const agent = await generateKeyPair();
    const token = await mintToken(org, orgKey, agent.publicKey);
    expect(await p.verifyAgent(token)).not.toBeNull();
    const rop = op();
    expect(await p.revokeAgent(agent.publicKey, rop)).toBe(true);
    expect(await p.revokeAgent(agent.publicKey, rop)).toBe(true);
    expect(await p.verifyAgent(token)).toBeNull();
    expect(await p.verifyAgent(await mintToken(org, orgKey, agent.publicKey, { iat: Date.now() + 1 }))).toBeNull();
    expect(await p.revokeAgent("not-a-key", op())).toBe(false);
    const later = await generateKeyPair();
    expect(await p.revokeAgent(later.publicKey, op())).toBe(true);
    expect(await p.verifyAgent(await mintToken(org, orgKey, later.publicKey))).toBeNull();
  });
});

describe("org-level revocation (L7)", () => {
  it("revokeAllTokens rejects every token issued before the cut-off, monotonically", async () => {
    const org = freshOrg();
    const orgKey = await verifyOrg(org);
    const p = stubFor(org);
    const now = Date.now();
    const before = await mintToken(org, orgKey, (await generateKeyPair()).publicKey, { iat: now - 1000 });
    expect(await p.verifyAgent(before)).not.toBeNull();
    expect(await p.revokeAllTokens(now, op())).toBe(true);
    expect(await p.verifyAgent(before)).toBeNull();
    const after = await mintToken(org, orgKey, (await generateKeyPair()).publicKey, { iat: now + 1 });
    expect(await p.verifyAgent(after)).not.toBeNull();
    expect(await p.revokeAllTokens(now - 60_000, op())).toBe(true);
    expect((await p.info()).tokens_not_before).toBe(now);
    expect(await p.revokeAllTokens(now + 60 * 60_000, op())).toBe(false);
    expect(await stubFor(freshOrg()).revokeAllTokens(now, op())).toBe(false);
  });

  it("applyOrgRevocation: org signature, ts window, nonce replay protection", async () => {
    const org = freshOrg();
    const orgKey = await verifyOrg(org);
    const p = stubFor(org);
    const agent = await generateKeyPair();
    const token = await mintToken(org, orgKey, agent.publicKey);
    const rev: OrgRevocation = { v: 1, op: "revoke", org, target: agent.publicKey, ts: Date.now(), nonce: nonce() };
    const sig = await signOrgRevocation(rev, orgKey.privateKey);

    const attacker = await generateKeyPair();
    expect(await p.applyOrgRevocation(rev, await signOrgRevocation(rev, attacker.privateKey))).toBe("bad_signature");
    expect(await p.verifyAgent(token)).not.toBeNull();

    expect(await p.applyOrgRevocation(rev, sig)).toBe("revoked");
    expect(await p.verifyAgent(token)).toBeNull();
    expect(await p.applyOrgRevocation(rev, sig)).toBe("revoked");
    const reuse = { ...rev, target: ORG_REVOKE_ALL };
    expect(await p.applyOrgRevocation(reuse, await signOrgRevocation(reuse, orgKey.privateKey))).toBe("replay");

    const stale = { ...rev, nonce: nonce(), ts: Date.now() - 10 * 60_000 };
    expect(await p.applyOrgRevocation(stale, await signOrgRevocation(stale, orgKey.privateKey))).toBe("stale");
    const wrongOrg = { ...rev, nonce: nonce(), org: freshOrg() };
    expect(await p.applyOrgRevocation(wrongOrg, await signOrgRevocation(wrongOrg, orgKey.privateKey))).toBe("bad_request");
    const unverified = freshOrg();
    const u = { ...rev, nonce: nonce(), org: unverified };
    expect(await stubFor(unverified).applyOrgRevocation(u, await signOrgRevocation(u, orgKey.privateKey))).toBe("unverified");

    const t2 = await mintToken(org, orgKey, (await generateKeyPair()).publicKey, { iat: Date.now() - 1000 });
    expect(await p.verifyAgent(t2)).not.toBeNull();
    const all: OrgRevocation = { v: 1, op: "revoke", org, target: ORG_REVOKE_ALL, ts: Date.now(), nonce: nonce() };
    expect(await p.applyOrgRevocation(all, await signOrgRevocation(all, orgKey.privateKey))).toBe("revoked");
    expect(await p.verifyAgent(t2)).toBeNull();
  });
});

describe("quota", () => {
  const usage = (i: PrincipalDO, day: string) =>
    sqlOf(i)
      .exec<{ staged_writes: number; receipts: number }>("SELECT staged_writes, receipts FROM quota WHERE day = ?", day)
      .toArray()[0];

  it("charges per UTC day against DEFAULT_QUOTA, all-or-nothing", async () => {
    const org = freshOrg();
    await inDO(org, async (i) => {
      const day1 = Date.UTC(2026, 11, 14, 12);
      i.now = () => day1;
      expect(await i.chargeQuota("stage", DEFAULT_QUOTA.stage - 1)).toBe(true);
      expect(await i.chargeQuota("stage", 2)).toBe(false);
      expect(await i.chargeQuota("stage", 1)).toBe(true);
      expect(await i.chargeQuota("stage", 1)).toBe(false);
      expect(await i.chargeQuota("receipt", 10)).toBe(true);
      expect(usage(i, "2026-12-14")).toEqual({ staged_writes: DEFAULT_QUOTA.stage, receipts: 10 });
      i.now = () => Date.UTC(2026, 11, 15, 0, 0, 1);
      expect(await i.chargeQuota("stage", 1)).toBe(true);
      expect(await i.chargeQuota("receipt", DEFAULT_QUOTA.receipt + 1)).toBe(false);
      expect(await i.chargeQuota("stage", -1)).toBe(false);
      expect(await i.chargeQuota("stage", 1.5)).toBe(false);
      expect(await i.chargeQuota("bogus" as never, 1)).toBe(false);
    });
  });

  it("is idempotent per opId", async () => {
    const org = freshOrg();
    const p = stubFor(org);
    const o = op();
    expect(await p.chargeQuota("receipt", 100, o)).toBe(true);
    expect(await p.chargeQuota("receipt", 100, o)).toBe(true);
    expect(await p.chargeQuota("receipt", 100, o)).toBe(true);
    const full = op();
    expect(await p.chargeQuota("receipt", DEFAULT_QUOTA.receipt, full)).toBe(false);
    expect(await p.chargeQuota("receipt", DEFAULT_QUOTA.receipt, full)).toBe(false);
    await inDO(org, (i) => {
      expect(usage(i, new Date().toISOString().slice(0, 10))?.receipts).toBe(100);
    });
  });
});

describe("setReputation", () => {
  it("writes score + cluster, clamps, validates, dedupes", async () => {
    const org = freshOrg();
    const p = stubFor(org);
    const o = op();
    expect(await p.setReputation(0.75, "g:0123456789abcdef", o)).toBe(true);
    expect(await p.reputation()).toEqual({ score: 0.75, cluster: "g:0123456789abcdef" });
    expect(await p.setReputation(0.1, "c:ffff", o)).toBe(true);
    expect(await p.reputation()).toEqual({ score: 0.75, cluster: "g:0123456789abcdef" });
    expect(await p.setReputation(7, "c:x", op())).toBe(true);
    expect((await p.reputation()).score).toBe(1);
    expect(await p.setReputation(NaN, "c:x", op())).toBe(false);
    expect(await p.setReputation(0.5, "Bad Cluster!", op())).toBe(false);
    expect(await p.setReputation(0.5, "c:x", op(), "bogus" as never)).toBe(false);
    expect(await p.reputation()).toEqual({ score: 1, cluster: "c:x" });
  });

  it("every write is appended to the public audit trail, newest first, with its source", async () => {
    const org = freshOrg();
    const p = stubFor(org);
    expect(await p.setReputation(0.2, "c:00000000000000a1", op())).toBe(true);
    const o = op();
    expect(await p.setReputation(0.9, "c:00000000000000a2", o, "admin")).toBe(true);
    expect(await p.setReputation(0.9, "c:00000000000000a2", o, "admin")).toBe(true);
    const h = await p.reputationHistory();
    expect(h.map((e) => [e.score, e.cluster, e.source, e.prev_score])).toEqual([
      [0.9, "c:00000000000000a2", "admin", 0.2],
      [0.2, "c:00000000000000a1", "nightly", null],
    ]);
  });
});
