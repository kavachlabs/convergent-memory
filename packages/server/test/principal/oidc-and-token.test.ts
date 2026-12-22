import {
  CLOCK_SKEW_MS,
  generateKeyPair,
  principalName,
  toBase64Url,
  utf8,
} from "@cm/shared";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  handleRequest,
  metrics,
  setVerifyFetcher,
  VERIFY_GITHUB_TOKEN_PATH,
  VERIFY_OIDC_PATH,
  verifyLimiters,
} from "../../src/gateway";
import type { PrincipalDO } from "../../src/principal/PrincipalDO";
import {
  DEFAULT_GITHUB_API_URL,
  DEFAULT_GITHUB_OIDC_AUDIENCE,
  DEFAULT_GITHUB_OIDC_ISSUER,
  DEFAULT_GITHUB_OIDC_JWKS_URL,
  type Fetcher,
  type SupportedOidcAlg,
  verifyGithubOidcJwt,
  verifyGithubOrgToken,
} from "../../src/principal/verification";
import { ctx, makeWorld, post } from "../gateway/harness";
import { freshOrg, inDO, mintToken } from "./helpers";

interface TestRsaKey {
  kid: string;
  alg: SupportedOidcAlg;
  privateKey: CryptoKey;
  publicJwk: Record<string, unknown>;
}

async function generateRsaTestKey(kid: string, alg: SupportedOidcAlg = "RS256"): Promise<TestRsaKey> {
  const genAlg =
    alg === "RS256"
      ? ({
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        } as const)
      : ({
          name: "RSA-PSS",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        } as const);
  const kp = (await crypto.subtle.generateKey(genAlg, true, ["sign", "verify"])) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
  return {
    kid,
    alg,
    privateKey: kp.privateKey,
    publicJwk: {
      kty: "RSA",
      use: "sig",
      alg,
      kid,
      n: exported.n,
      e: exported.e,
    },
  };
}

async function signJwt(
  key: TestRsaKey,
  claims: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {},
): Promise<string> {
  const header = { alg: key.alg, typ: "JWT", kid: key.kid, ...headerOverrides };
  const hB64 = toBase64Url(utf8(JSON.stringify(header)));
  const pB64 = toBase64Url(utf8(JSON.stringify(claims)));
  const signingInput = utf8(`${hB64}.${pB64}`);
  const signAlg =
    key.alg === "RS256"
      ? ({ name: "RSASSA-PKCS1-v1_5" } as const)
      : ({ name: "RSA-PSS", saltLength: 32 } as const);
  const sig = await crypto.subtle.sign(signAlg, key.privateKey, signingInput as Uint8Array<ArrayBuffer>);
  return `${hB64}.${pB64}.${toBase64Url(new Uint8Array(sig))}`;
}

let rsaPrimary: TestRsaKey;
let rsaRotated: TestRsaKey;
let rsaAttacker: TestRsaKey;
let rsaPss: TestRsaKey;

beforeAll(async () => {
  [rsaPrimary, rsaRotated, rsaAttacker, rsaPss] = await Promise.all([
    generateRsaTestKey("gh-kid-1", "RS256"),
    generateRsaTestKey("gh-kid-2", "RS256"),
    generateRsaTestKey("gh-kid-1", "RS256"),
    generateRsaTestKey("gh-pss-1", "PS256"),
  ]);
});

beforeEach(() => {
  metrics.reset();
  verifyLimiters.reset();
  setVerifyFetcher(null);
});

afterEach(() => {
  setVerifyFetcher(null);
});

function baseOidcClaims(nowMs: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const nowSec = Math.floor(nowMs / 1000);
  return {
    iss: DEFAULT_GITHUB_OIDC_ISSUER,
    aud: DEFAULT_GITHUB_OIDC_AUDIENCE,
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 300,
    repository_owner: "Acme-Org",
    repository: "Acme-Org/payments-sdk",
    ...overrides,
  };
}

describe("verifyGithubOidcJwt (WebCrypto RSA + JWKS Fetcher)", () => {
  it("verifies valid RS256 and PS256 JWTs and normalizes repository_owner to gh:<lowercase>", async () => {
    const now = 1_750_000_000_000;
    const calls: string[] = [];
    const fetcher: Fetcher = async (url) => {
      calls.push(url);
      return Response.json({ keys: [rsaPrimary.publicJwk, rsaPss.publicJwk] });
    };

    const jwtRs = await signJwt(rsaPrimary, baseOidcClaims(now));
    const r1 = await verifyGithubOidcJwt(jwtRs, { fetcher, now });
    expect(r1).toEqual({ ok: true, org: "gh:acme-org", owner: "acme-org" });
    expect(calls).toEqual([DEFAULT_GITHUB_OIDC_JWKS_URL]);

    // Second call with cached kid does not re-fetch JWKS; supports PS256 and array aud + repository prefix fallback.
    const claimsPss = baseOidcClaims(now, { aud: ["other", "blindfold"], repository_owner: undefined, repository: "BetaLabs/cli" });
    const jwtPss = await signJwt(rsaPss, claimsPss);
    const r2 = await verifyGithubOidcJwt(jwtPss, { fetcher, now: now + 1_000 });
    expect(r2).toEqual({ ok: true, org: "gh:betalabs", owner: "betalabs" });
    expect(calls).toHaveLength(1);
  });

  it("refreshes JWKS automatically when GitHub rotates signing keys by kid", async () => {
    const now = 1_750_000_000_000;
    let activeKeys = [rsaPrimary.publicJwk];
    let fetches = 0;
    const fetcher: Fetcher = async () => {
      fetches++;
      return Response.json({ keys: activeKeys });
    };

    const jwt1 = await signJwt(rsaPrimary, baseOidcClaims(now));
    expect((await verifyGithubOidcJwt(jwt1, { fetcher, now })).ok).toBe(true);
    expect(fetches).toBe(1);

    // Key rotates to gh-kid-2
    activeKeys = [rsaRotated.publicJwk];
    const jwt2 = await signJwt(rsaRotated, baseOidcClaims(now + 5_000));
    const rotatedRes = await verifyGithubOidcJwt(jwt2, { fetcher, now: now + 5_000 });
    expect(rotatedRes).toEqual({ ok: true, org: "gh:acme-org", owner: "acme-org" });
    expect(fetches).toBe(2);
  });

  it("rejects expired JWT, future nbf/iat (with CLOCK_SKEW_MS), wrong iss, wrong aud, and bad signature", async () => {
    const now = 1_750_000_000_000;
    const nowSec = Math.floor(now / 1000);
    const skewSec = Math.floor(CLOCK_SKEW_MS / 1000);
    const fetcher: Fetcher = async () => Response.json({ keys: [rsaPrimary.publicJwk] });

    // Within clock skew -> still accepted
    const withinSkew = await signJwt(rsaPrimary, baseOidcClaims(now, { iat: nowSec - 600, nbf: nowSec - 600, exp: nowSec - skewSec + 5 }));
    expect((await verifyGithubOidcJwt(withinSkew, { fetcher, now })).ok).toBe(true);

    // Expired beyond CLOCK_SKEW_MS
    const expired = await signJwt(rsaPrimary, baseOidcClaims(now, { iat: nowSec - 900, nbf: nowSec - 900, exp: nowSec - skewSec - 5 }));
    expect(await verifyGithubOidcJwt(expired, { fetcher, now })).toEqual({ ok: false, status: 401, reason: "expired" });

    // Future nbf beyond CLOCK_SKEW_MS
    const futureNbf = await signJwt(rsaPrimary, baseOidcClaims(now, { nbf: nowSec + skewSec + 10, exp: nowSec + skewSec + 300 }));
    expect(await verifyGithubOidcJwt(futureNbf, { fetcher, now })).toEqual({ ok: false, status: 401, reason: "not_yet_valid" });

    // Future iat beyond CLOCK_SKEW_MS
    const futureIat = await signJwt(rsaPrimary, baseOidcClaims(now, { iat: nowSec + skewSec + 10, exp: nowSec + skewSec + 300 }));
    expect(await verifyGithubOidcJwt(futureIat, { fetcher, now })).toEqual({ ok: false, status: 401, reason: "bad_iat" });

    // Wrong iss
    const wrongIss = await signJwt(rsaPrimary, baseOidcClaims(now, { iss: "https://evil.example.com" }));
    expect(await verifyGithubOidcJwt(wrongIss, { fetcher, now })).toEqual({ ok: false, status: 401, reason: "wrong_iss" });

    // Wrong aud
    const wrongAud = await signJwt(rsaPrimary, baseOidcClaims(now, { aud: "not-blindfold" }));
    expect(await verifyGithubOidcJwt(wrongAud, { fetcher, now })).toEqual({ ok: false, status: 401, reason: "wrong_aud" });

    // Bad signature (signed by attacker RSA key claiming same kid)
    const badSig = await signJwt(rsaAttacker, baseOidcClaims(now));
    expect(await verifyGithubOidcJwt(badSig, { fetcher, now })).toEqual({ ok: false, status: 401, reason: "bad_signature" });

    // Tampered payload after valid signing
    const valid = await signJwt(rsaPrimary, baseOidcClaims(now));
    const [h, , s] = valid.split(".");
    const tamperedPayload = toBase64Url(utf8(JSON.stringify(baseOidcClaims(now, { repository_owner: "victim-org" }))));
    expect(await verifyGithubOidcJwt(`${h}.${tamperedPayload}.${s}`, { fetcher, now })).toEqual({
      ok: false,
      status: 401,
      reason: "bad_signature",
    });

    // Unsupported alg ("none" / "HS256")
    const noneAlg = `${toBase64Url(utf8('{"alg":"none","typ":"JWT"}'))}.${tamperedPayload}.sig`;
    expect(await verifyGithubOidcJwt(noneAlg, { fetcher, now })).toEqual({
      ok: false,
      status: 401,
      reason: "unsupported_alg",
    });

    // Invalid repository_owner
    const badOwner = await signJwt(rsaPrimary, baseOidcClaims(now, { repository_owner: "-bad_owner-", repository: undefined }));
    expect(await verifyGithubOidcJwt(badOwner, { fetcher, now })).toEqual({
      ok: false,
      status: 403,
      reason: "bad_repository_owner",
    });

    // JWKS 500 -> 503 unavailable
    const downFetcher: Fetcher = async () => new Response("upstream error", { status: 500 });
    expect(await verifyGithubOidcJwt(valid, { fetcher: downFetcher, now })).toEqual({
      ok: false,
      status: 503,
      reason: "jwks_unavailable",
    });
  });
});

describe("verifyGithubOrgToken (GitHub REST org membership check)", () => {
  it("accepts active admin and member for both 'acme' and 'gh:acme' with strict headers", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const fetcher: Fetcher = async (url, init) => {
      seen.push({ url, headers: new Headers(init?.headers) });
      return Response.json({
        state: "active",
        role: seen.length === 1 ? "admin" : "member",
        organization: { login: "Acme-Inc" },
      });
    };

    const r1 = await verifyGithubOrgToken("Acme-Inc", "gho_secret_token_123", { fetcher });
    expect(r1).toEqual({ ok: true, org: "gh:acme-inc", login: "acme-inc", role: "admin" });
    expect(seen[0]!.url).toBe(`${DEFAULT_GITHUB_API_URL}/user/memberships/orgs/acme-inc`);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer gho_secret_token_123");
    expect(seen[0]!.headers.get("accept")).toBe("application/vnd.github+json");
    expect(seen[0]!.headers.get("user-agent")).toBe("blindfold-verifier");

    const r2 = await verifyGithubOrgToken("gh:acme-inc", "gho_secret_token_456", { fetcher });
    expect(r2).toEqual({ ok: true, org: "gh:acme-inc", login: "acme-inc", role: "member" });
  });

  it("rejects pending membership, 403/404, 401 bad token, wrong org, and non-member/admin roles", async () => {
    // Pending membership -> 403
    expect(
      await verifyGithubOrgToken("acme", "gho_tok", {
        fetcher: async () => Response.json({ state: "pending", role: "member", organization: { login: "acme" } }),
      }),
    ).toEqual({ ok: false, status: 403, reason: "forbidden" });

    // Wrong organization.login -> 403
    expect(
      await verifyGithubOrgToken("acme", "gho_tok", {
        fetcher: async () => Response.json({ state: "active", role: "admin", organization: { login: "other-org" } }),
      }),
    ).toEqual({ ok: false, status: 403, reason: "forbidden" });

    // Unsupported role (e.g. billing_manager) -> 403
    expect(
      await verifyGithubOrgToken("acme", "gho_tok", {
        fetcher: async () => Response.json({ state: "active", role: "billing_manager", organization: { login: "acme" } }),
      }),
    ).toEqual({ ok: false, status: 403, reason: "forbidden" });

    // GitHub 403 / 404 -> 403
    expect(
      await verifyGithubOrgToken("acme", "gho_tok", {
        fetcher: async () => new Response("forbidden", { status: 403 }),
      }),
    ).toEqual({ ok: false, status: 403, reason: "forbidden" });
    expect(
      await verifyGithubOrgToken("acme", "gho_tok", {
        fetcher: async () => new Response("not found", { status: 404 }),
      }),
    ).toEqual({ ok: false, status: 403, reason: "forbidden" });

    // GitHub 401 -> 401
    expect(
      await verifyGithubOrgToken("acme", "gho_bad", {
        fetcher: async () => new Response("bad credentials", { status: 401 }),
      }),
    ).toEqual({ ok: false, status: 401, reason: "unauthorized" });

    // Invalid org format -> 400 without touching network
    let called = false;
    expect(
      await verifyGithubOrgToken("dns:acme.dev", "gho_tok", {
        fetcher: async () => {
          called = true;
          return new Response("no", { status: 500 });
        },
      }),
    ).toEqual({ ok: false, status: 400, reason: "bad_org" });
    expect(called).toBe(false);
  });
});

describe("Gateway routes POST /v1/principals/verify/oidc and /verify/github-token", () => {
  it("gateway harness: verifies OIDC JWT, binds pubkey on gh:<owner>, and rejects invalid requests", async () => {
    const w = await makeWorld("workerd");
    const orgKey = await generateKeyPair();
    setVerifyFetcher(async () => Response.json({ keys: [rsaPrimary.publicJwk] }));

    const now = Date.now();
    const validJwt = await signJwt(rsaPrimary, baseOidcClaims(now, { repository_owner: "Stripe", repository: "Stripe/stripe-node" }));
    const okRes = await handleRequest(post(VERIFY_OIDC_PATH, { pubkey: orgKey.publicKey }, validJwt), w.env, ctx());
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      verified: true,
      org: "gh:stripe",
      pubkey: orgKey.publicKey,
      method: "github_oidc",
    });
    expect(w.principalName).toContain("principal:gh:stripe");
    expect(w.calls.principal.find((c) => c.method === "bindVerifiedKey")?.args.slice(0, 2)).toEqual([
      orgKey.publicKey,
      "github_oidc",
    ]);

    // Failure modes: missing bearer, expired JWT, wrong iss, wrong aud, bad signature, bad body, 405 GET
    verifyLimiters.reset();
    expect((await handleRequest(post(VERIFY_OIDC_PATH, { pubkey: orgKey.publicKey }), w.env, ctx())).status).toBe(401);

    const expiredJwt = await signJwt(
      rsaPrimary,
      baseOidcClaims(now, { iat: Math.floor(now / 1000) - 900, nbf: Math.floor(now / 1000) - 900, exp: Math.floor(now / 1000) - 600 }),
    );
    expect((await handleRequest(post(VERIFY_OIDC_PATH, { pubkey: orgKey.publicKey }, expiredJwt), w.env, ctx())).status).toBe(401);

    const wrongIss = await signJwt(rsaPrimary, baseOidcClaims(now, { iss: "https://other.issuer" }));
    expect((await handleRequest(post(VERIFY_OIDC_PATH, { pubkey: orgKey.publicKey }, wrongIss), w.env, ctx())).status).toBe(401);

    verifyLimiters.reset();
    const wrongAud = await signJwt(rsaPrimary, baseOidcClaims(now, { aud: "wrong" }));
    expect((await handleRequest(post(VERIFY_OIDC_PATH, { pubkey: orgKey.publicKey }, wrongAud), w.env, ctx())).status).toBe(401);

    const badSig = await signJwt(rsaAttacker, baseOidcClaims(now));
    expect((await handleRequest(post(VERIFY_OIDC_PATH, { pubkey: orgKey.publicKey }, badSig), w.env, ctx())).status).toBe(401);

    expect((await handleRequest(post(VERIFY_OIDC_PATH, { pubkey: "bad" }, validJwt), w.env, ctx())).status).toBe(400);
    expect((await handleRequest(post(VERIFY_OIDC_PATH, { pubkey: orgKey.publicKey, extra: 1 }, validJwt), w.env, ctx())).status).toBe(400);
    expect((await handleRequest(new Request("https://gw.test" + VERIFY_OIDC_PATH, { method: "GET" }), w.env, ctx())).status).toBe(405);
  });

  it("gateway harness: verifies GitHub token org membership and rejects pending/403/wrong org/401", async () => {
    const w = await makeWorld("workerd");
    const orgKey = await generateKeyPair();

    let ghResponse: () => Response = () =>
      Response.json({ state: "active", role: "member", organization: { login: "vercel" } });
    setVerifyFetcher(async () => ghResponse());

    const okRes = await handleRequest(
      post(VERIFY_GITHUB_TOKEN_PATH, { org: "Vercel", pubkey: orgKey.publicKey }, "gho_valid_member"),
      w.env,
      ctx(),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      verified: true,
      org: "gh:vercel",
      pubkey: orgKey.publicKey,
      method: "github_token",
    });

    // Pending -> 403
    ghResponse = () => Response.json({ state: "pending", role: "member", organization: { login: "vercel" } });
    expect(
      (await handleRequest(post(VERIFY_GITHUB_TOKEN_PATH, { org: "gh:vercel", pubkey: orgKey.publicKey }, "gho_pending"), w.env, ctx()))
        .status,
    ).toBe(403);

    // Wrong org -> 403
    ghResponse = () => Response.json({ state: "active", role: "admin", organization: { login: "someone-else" } });
    expect(
      (await handleRequest(post(VERIFY_GITHUB_TOKEN_PATH, { org: "vercel", pubkey: orgKey.publicKey }, "gho_wrong"), w.env, ctx()))
        .status,
    ).toBe(403);

    // GitHub 403 -> 403
    verifyLimiters.reset();
    ghResponse = () => new Response("forbidden", { status: 403 });
    expect(
      (await handleRequest(post(VERIFY_GITHUB_TOKEN_PATH, { org: "vercel", pubkey: orgKey.publicKey }, "gho_403"), w.env, ctx())).status,
    ).toBe(403);

    // GitHub 401 -> 401
    ghResponse = () => new Response("bad credentials", { status: 401 });
    expect(
      (await handleRequest(post(VERIFY_GITHUB_TOKEN_PATH, { org: "vercel", pubkey: orgKey.publicKey }, "gho_401"), w.env, ctx())).status,
    ).toBe(401);
  });

  it("end-to-end with real PrincipalDO: binds org key without holding private key, verifies offline AgentTokens, and enforces key rotation", async () => {
    const orgId = freshOrg("gh");
    const login = orgId.slice(3);
    const key1 = await generateKeyPair();
    const key2 = await generateKeyPair();
    const agentKp = await generateKeyPair();

    // 1. Bind key1 via real gateway -> POST /v1/principals/verify/oidc -> real PrincipalDO
    setVerifyFetcher(async (url) => {
      if (url === DEFAULT_GITHUB_OIDC_JWKS_URL) return Response.json({ keys: [rsaPrimary.publicJwk] });
      return Response.json({ state: "active", role: "admin", organization: { login } });
    });

    const now = Date.now();
    const jwt = await signJwt(rsaPrimary, baseOidcClaims(now, { repository_owner: login, repository: `${login}/app` }));
    const res1 = await exports.default.fetch(
      new Request("https://gw.test" + VERIFY_OIDC_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
          "cf-connecting-ip": "10.77.1.1",
        },
        body: JSON.stringify({ pubkey: key1.publicKey }),
      }),
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      verified: true,
      org: orgId,
      pubkey: key1.publicKey,
      method: "github_oidc",
    });

    const stub = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(orgId)));
    const info1 = await stub.info();
    expect(info1.verified).toBe(true);
    expect(info1.verified_by).toBe("github_oidc");
    expect(info1.pubkey).toBe(key1.publicKey);

    // Offline 24h AgentToken signed with key1.privateKey verifies on PrincipalDO
    const tok1 = await mintToken(orgId, key1, agentKp.publicKey, { iat: now });
    expect(await stub.verifyAgent(tok1)).toEqual({ org: orgId, harness: "claude-code", vendor: "anthropic" });

    // 2. Rotate to key2 via POST /v1/principals/verify/github-token; ensure token never persisted in SQLite
    const secretGhToken = "gho_super_secret_do_not_persist_xyz";
    const res2 = await exports.default.fetch(
      new Request("https://gw.test" + VERIFY_GITHUB_TOKEN_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${secretGhToken}`,
          "cf-connecting-ip": "10.77.1.2",
        },
        body: JSON.stringify({ org: login, pubkey: key2.publicKey }),
      }),
    );
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({
      verified: true,
      org: orgId,
      pubkey: key2.publicKey,
      method: "github_token",
    });

    // Old token under key1 is immediately rejected; new token under key2 verifies
    expect(await stub.verifyAgent(tok1)).toBeNull();
    const rotatedAt = (await stub.info()).rotated_at!;
    expect(rotatedAt).toBeTypeOf("number");
    const tok2 = await mintToken(orgId, key2, agentKp.publicKey, { iat: rotatedAt + 1 });
    expect(await stub.verifyAgent(tok2)).toEqual({ org: orgId, harness: "claude-code", vendor: "anthropic" });

    // Retired key1 cannot be rebound (409)
    const resRetired = await exports.default.fetch(
      new Request("https://gw.test" + VERIFY_GITHUB_TOKEN_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${secretGhToken}`,
          "cf-connecting-ip": "10.77.1.3",
        },
        body: JSON.stringify({ org: orgId, pubkey: key1.publicKey }),
      }),
    );
    expect(resRetired.status).toBe(409);

    // Inspect PrincipalDO SQLite storage directly: neither private key nor GitHub token nor OIDC JWT exists anywhere
    await runInDurableObject(stub, async (_instance: PrincipalDO, state) => {
      const dump = JSON.stringify({
        identity: state.storage.sql.exec("SELECT * FROM identity").toArray(),
        ops: state.storage.sql.exec("SELECT * FROM ops").toArray(),
        retired: state.storage.sql.exec("SELECT * FROM retired_keys").toArray(),
      });
      expect(dump).not.toContain(secretGhToken);
      expect(dump).not.toContain(jwt);
      expect(dump).not.toContain(key1.privateKey);
      expect(dump).not.toContain(key2.privateKey);
    });

    // Calling bindVerifiedKey on a dns: PrincipalDO throws method_mismatch
    const dnsOrg = freshOrg("dns");
    await inDO(dnsOrg, async (i) => {
      await expect(i.bindVerifiedKey(key1.publicKey, "github_oidc", "op_test_dns_mismatch_0001")).rejects.toThrow("method_mismatch");
    });
  });
});
