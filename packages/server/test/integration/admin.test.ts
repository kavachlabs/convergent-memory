/**
 * Operator routes (gateway/admin.ts): off by default, bearer-gated, revoke + audited reputation override only.
 * Public principal routes (gateway/principals.ts): verify start/complete with the org's own key, org-signed
 * revocation, public reputation history.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  generateKeyPair,
  ORG_REVOKE_ALL,
  type OrgRevocation,
  ROUTES,
  roomRoute,
  signOrgRevocation,
  toBase64Url,
} from "@cm/shared";
import { describe, expect, it } from "vitest";
import { handleAdmin } from "../../src/gateway/admin";
import type { PrincipalDO } from "../../src/principal/PrincipalDO";
import { addAgent, gw, postJson, principal, signedClaim, stage, unique, verifyOrg } from "./world";

const SECRET = "s".repeat(40);
const call = (sub: string, body: unknown, auth = SECRET, e = { ...env, ADMIN_TOKEN: SECRET }) =>
  handleAdmin(
    new Request(`https://gw.test/v1/admin/principals/${sub}`, {
      method: "POST",
      headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    e,
    `/v1/admin/principals/${sub}`,
  );
const nonce = () => toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
let ipN = 0;
const ip = () => ({ "cf-connecting-ip": `10.250.${(ipN >> 8) & 255}.${ipN++ & 255}` });

describe("admin routes", () => {
  it("are 404 when ADMIN_TOKEN is unset (the default deployment)", async () => {
    expect((await gw("/v1/admin/principals/revoke", { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("no longer mint tokens or complete verification", async () => {
    const o = await verifyOrg("adm");
    expect((await call("agents", { org: o.org, agent_key: o.orgKey.publicKey, harness: "x", vendor: "y" })).status).toBe(404);
    expect((await call("complete", { org: o.org })).status).toBe(404);
  });

  it("need the bearer secret; reputation overrides are audited publicly; revoke works per agent and org-wide", async () => {
    const o = await verifyOrg("adm");
    const agent = await addAgent(o, "anthropic");
    const room = `web:demo.rooms.local/${unique("adm")}`;
    expect((await call("reputation", { org: o.org, score: 0.8, cluster: "c:0000000000000ad1" }, "x".repeat(40))).status).toBe(401);
    expect((await call("revoke", { org: "dns:BAD", agent_key: agent.publicKey })).status).toBe(400);
    expect((await stage(agent, { room })).res.status).toBe(202);

    // A caller-supplied op_id is ignored: two overrides with the same op_id both apply.
    const op_id = "op_attackerchosen0001";
    expect(await (await call("reputation", { org: o.org, score: 0.8, cluster: "c:0000000000000ad1", op_id })).json()).toEqual({ ok: true });
    expect(await (await call("reputation", { org: o.org, score: 0.6, cluster: "c:0000000000000ad1", op_id })).json()).toEqual({ ok: true });
    expect((await principal(o.org).reputation()).score).toBe(0.6);
    const hist = await gw(`/v1/principals/${encodeURIComponent(o.org)}/reputation-history`);
    expect(hist.status).toBe(200);
    const body = (await hist.json()) as { org: string; entries: { score: number; source: string }[] };
    expect(body.org).toBe(o.org);
    expect(body.entries.slice(0, 2).map((e) => [e.score, e.source])).toEqual([
      [0.6, "admin"],
      [0.8, "admin"],
    ]);

    expect(await (await call("revoke", { org: o.org, agent_key: agent.publicKey })).json()).toEqual({ revoked: true });
    expect((await stage(agent, { room })).res.status).toBe(401);
    const other = await addAgent(o, "openai");
    expect((await stage(other, { room })).res.status).toBe(202);
    expect(await (await call("revoke", { org: o.org, all: true })).json()).toEqual({ revoked: true });
    expect((await stage(other, { room })).res.status).toBe(401);
  });
});

describe("public principal routes", () => {
  it("verify start requires a well-formed org public key; complete binds it", async () => {
    const domain = `${unique("pub")}.dev`;
    expect((await postJson(ROUTES.verify, { method: "dns_txt", domain }, undefined, ip())).status).toBe(400);
    expect((await postJson(ROUTES.verify, { method: "dns_txt", domain, pubkey: "short" }, undefined, ip())).status).toBe(400);
    expect((await postJson(ROUTES.verify, { method: "dns_txt", domain, pubkey: "A".repeat(43), x: 1 }, undefined, ip())).status).toBe(400);
    // N2: complete names the key; without it the request is malformed.
    expect((await postJson(ROUTES.verify + "/complete", { method: "dns_txt", domain }, undefined, ip())).status).toBe(400);
    // Nothing published: complete reports unverified.
    await runInDurableObject(principal(`dns:${domain}`), (i: PrincipalDO) => {
      i.verifier.fetcher = async () => Response.json({ Status: 0, Answer: [] });
    });
    const pubkey = (await generateKeyPair()).publicKey;
    expect(await (await postJson(ROUTES.verify + "/complete", { method: "dns_txt", domain, pubkey }, undefined, ip())).json()).toEqual({
      verified: false,
      pubkey: null,
    });
    expect((await gw(ROUTES.verify + "/complete", { headers: ip() })).status).toBe(405);
  });

  it("org-signed revocation: verified against the bound key, with ts + nonce replay protection", async () => {
    const o = await verifyOrg("orev");
    const a = await addAgent(o, "anthropic");
    const b = await addAgent(o, "openai");
    const room = `web:demo.rooms.local/${unique("orev")}`;
    expect((await stage(a, { room })).res.status).toBe(202);

    const rev: OrgRevocation = { v: 1, op: "revoke", org: o.org, target: a.publicKey, ts: Date.now(), nonce: nonce() };
    // Signed by the agent's key (not the org key): refused.
    const forged = { revocation: rev, sig: await signOrgRevocation(rev, a.privateKey) };
    expect((await postJson("/v1/principals/revoke", forged, undefined, ip())).status).toBe(401);
    expect((await stage(a, { room })).res.status).toBe(202);

    const good = { revocation: rev, sig: await signOrgRevocation(rev, o.orgKey.privateKey) };
    const r = await postJson("/v1/principals/revoke", good, undefined, ip());
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ revoked: true });
    expect((await stage(a, { room })).res.status).toBe(401);
    expect((await stage(b, { room })).res.status).toBe(202);

    // Nonce reuse with different content is a replay; stale ts is refused; malformed bodies are 400.
    const all: OrgRevocation = { ...rev, target: ORG_REVOKE_ALL };
    expect(
      (await postJson("/v1/principals/revoke", { revocation: all, sig: await signOrgRevocation(all, o.orgKey.privateKey) }, undefined, ip()))
        .status,
    ).toBe(409);
    const stale: OrgRevocation = { ...all, nonce: nonce(), ts: Date.now() - 60 * 60_000 };
    expect(
      (await postJson("/v1/principals/revoke", { revocation: stale, sig: await signOrgRevocation(stale, o.orgKey.privateKey) }, undefined, ip()))
        .status,
    ).toBe(400);
    expect((await postJson("/v1/principals/revoke", { revocation: rev }, undefined, ip())).status).toBe(400);
    expect((await stage(b, { room })).res.status).toBe(202);

    // Org-wide revocation kills every token issued before ts.
    const allNow: OrgRevocation = { ...all, nonce: nonce(), ts: Date.now() };
    expect(
      (await postJson("/v1/principals/revoke", { revocation: allNow, sig: await signOrgRevocation(allNow, o.orgKey.privateKey) }, undefined, ip()))
        .status,
    ).toBe(200);
    expect((await stage(b, { room })).res.status).toBe(401);
  });

  it("reputation-history rejects malformed org ids", async () => {
    expect((await gw("/v1/principals/not-an-org/reputation-history")).status).toBe(400);
    expect((await gw(`/v1/principals/${encodeURIComponent("dns:x.dev")}/reputation-history`, { method: "POST" })).status).toBe(405);
  });

  it("a signed claim can be built against the org-minted token (smoke)", async () => {
    const o = await verifyOrg("smk");
    const a = await addAgent(o, "anthropic");
    const room = `web:demo.rooms.local/${unique("smk")}`;
    const sc = await signedClaim(a, { room });
    expect((await postJson(roomRoute(ROUTES.stage, room), sc, a.token)).status).toBe(202);
  });
});
