/**
 * Fix round 2, identity lane (C1), through the REAL gateway and Durable Objects:
 *  - N2: stateless verification challenges; nobody can block another key's onboarding or rotation.
 *  - N4: a token minted under the new key before verify-complete is refused at the gateway (iat < rotated_at).
 *  - H5 / M5: admin and rpc reputation overrides land in the transparency log, not only in the Principal DO.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { generateKeyPair, type LogLeafEvent, ROUTES, signAgentToken, TOKEN_TTL_MS, type VerificationChallenge } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { handleAdmin } from "../../src/gateway/admin";
import { verifyLimiters } from "../../src/gateway/ratelimit";
import type { PrincipalDO } from "../../src/principal/PrincipalDO";
import { gw, op, postJson, principal, stage, unique, verifyOrg, type Agent, type Org } from "./world";

let ipN = 0;
const ip = () => ({ "cf-connecting-ip": `10.251.${(ipN >> 8) & 255}.${ipN++ & 255}` });

/** Every TXT lookup for `name` answers with the current contents of `values`. */
function publish(org: string, name: string, values: string[]): Promise<void> {
  return runInDurableObject(principal(org), (i: PrincipalDO) => {
    i.verifier.fetcher = (async (url: string) => {
      const answer = new URL(url).searchParams.get("name") === name ? values.map((v) => ({ type: 16, data: `"${v}"` })) : [];
      return Response.json({ Status: 0, Answer: answer });
    }) as never;
  });
}

async function start(domain: string, pubkey: string): Promise<Response> {
  verifyLimiters.reset();
  return postJson(ROUTES.verify, { method: "dns_txt", domain, pubkey }, undefined, ip());
}

async function complete(domain: string, pubkey: string): Promise<{ verified: boolean; pubkey: string | null }> {
  verifyLimiters.reset();
  const r = await postJson(ROUTES.verifyComplete, { method: "dns_txt", domain, pubkey }, undefined, ip());
  expect(r.status).toBe(200);
  return (await r.json()) as { verified: boolean; pubkey: string | null };
}

describe("N2: stateless verification challenges", () => {
  it("32+ attacker starts with random keys do not block the victim; the attacker cannot reuse the victim's record", async () => {
    const domain = `${unique("n2")}.dev`;
    const org = `dns:${domain}`;
    for (let n = 0; n < 34; n++) expect((await start(domain, (await generateKeyPair()).publicKey)).status).toBe(200);
    const victim = await generateKeyPair();
    const res = await start(domain, victim.publicKey);
    expect(res.status).toBe(200);
    expect(res.headers.get("retry-after")).toBeNull();
    const ch = (await res.json()) as VerificationChallenge;
    await publish(org, ch.record_name!, [ch.record_value]);

    const attacker = await generateKeyPair();
    expect(await complete(domain, attacker.publicKey)).toEqual({ verified: false, pubkey: null });
    expect(await complete(domain, victim.publicKey)).toEqual({ verified: true, pubkey: victim.publicKey });
    expect(await complete(domain, attacker.publicKey)).toEqual({ verified: true, pubkey: victim.publicKey });
  });

  it("complete without the key is a 400", async () => {
    verifyLimiters.reset();
    const r = await postJson(ROUTES.verifyComplete, { method: "dns_txt", domain: `${unique("n2b")}.dev` }, undefined, ip());
    expect(r.status).toBe(400);
  });
});

describe("N4: tokens issued before a rotation are refused at the gateway", () => {
  it("a new-key token minted before verify-complete gets 401; one minted after gets 202", async () => {
    const o: Org = await verifyOrg("n4");
    const newKey = await generateKeyPair();
    const agentKp = await generateKeyPair();
    const mint = async (iat: number): Promise<Agent> => ({
      org: o.org,
      vendor: "anthropic",
      harness: "claude-code",
      publicKey: agentKp.publicKey,
      privateKey: agentKp.privateKey,
      token: await signAgentToken(
        { v: 1, org: o.org, agent_key: agentKp.publicKey, harness: "claude-code", vendor: "anthropic", iat, exp: iat + TOKEN_TTL_MS },
        newKey.privateKey,
      ),
    });
    const early = await mint(Date.now() - 1000);

    // Rotate: start for the new key, publish its record, complete.
    const res = await start(o.domain, newKey.publicKey);
    const ch = (await res.json()) as VerificationChallenge;
    await publish(o.org, ch.record_name!, [ch.record_value]);
    expect(await complete(o.domain, newKey.publicKey)).toEqual({ verified: true, pubkey: newKey.publicKey });
    const rotatedAt = (await principal(o.org).info()).rotated_at!;
    expect(rotatedAt).not.toBeNull();

    const room = `web:demo.rooms.local/${unique("n4")}`;
    expect((await stage(early, { room })).res.status).toBe(401);
    const late = await mint(Math.max(Date.now(), rotatedAt));
    expect((await stage(late, { room })).res.status).toBe(202);
  });
});

describe("H5 / M5: reputation overrides are in the transparency log", () => {
  const SECRET = "s".repeat(40);
  const admin = (body: unknown) =>
    handleAdmin(
      new Request("https://gw.test/v1/admin/principals/reputation", {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { ...env, ADMIN_TOKEN: SECRET },
      "/v1/admin/principals/reputation",
    );

  it("admin and rpc writes are logged with prev values; nightly writes are not", async () => {
    const o = await verifyOrg("h5");
    const p = principal(o.org);
    expect(await p.setReputation(0.3, "c:00000000000000b1", op())).toBe(true); // nightly
    expect(await (await admin({ org: o.org, score: 0.8, cluster: "c:00000000000000b2" })).json()).toEqual({ ok: true });
    expect(await p.setReputation(0.4, "c:00000000000000b3", op(), "rpc")).toBe(true);

    const hist = (await (await gw(`/v1/principals/${encodeURIComponent(o.org)}/reputation-history`)).json()) as {
      entries: { score: number; source: string; log_index: number | null }[];
    };
    const [rpc, adm, nightly] = hist.entries;
    expect([rpc!.source, adm!.source, nightly!.source]).toEqual(["rpc", "admin", "nightly"]);
    expect(nightly!.log_index).toBeNull();
    expect(adm!.log_index).not.toBeNull();
    expect(rpc!.log_index).toBeGreaterThan(adm!.log_index!);

    const leaf = async (i: number) => {
      const r = await gw(`/v1/log/${i}`);
      expect(r.status).toBe(200);
      return ((await r.json()) as { event: LogLeafEvent }).event;
    };
    expect(await leaf(adm!.log_index!)).toMatchObject({
      type: "reputation_override",
      org: o.org,
      source: "admin",
      score: 0.8,
      cluster: "c:00000000000000b2",
      prev_score: 0.3,
      prev_cluster: "c:00000000000000b1",
    });
    expect(await leaf(rpc!.log_index!)).toMatchObject({
      type: "reputation_override",
      source: "rpc",
      score: 0.4,
      prev_score: 0.8,
    });
  });

  it("an override whose log append fails is not applied", async () => {
    const o = await verifyOrg("h5f");
    const before = await principal(o.org).reputation();
    // A cluster the log refuses (it re-validates the record) makes the append throw before any local write.
    await runInDurableObject(principal(o.org), async (i: PrincipalDO) => {
      const e = (i as unknown as { env: { LOG: unknown } }).env;
      const saved = e.LOG;
      e.LOG = {
        idFromName: () => ({}),
        get: () => ({
          appendAudit: async () => {
            throw new Error("log down");
          },
        }),
      };
      try {
        await expect(i.setReputation(0.9, "c:00000000000000c1", op(), "admin")).rejects.toThrow("log down");
      } finally {
        e.LOG = saved;
      }
    });
    expect(await principal(o.org).reputation()).toEqual(before);
    expect((await principal(o.org).reputationHistory()).length).toBe(0);
  });
});
