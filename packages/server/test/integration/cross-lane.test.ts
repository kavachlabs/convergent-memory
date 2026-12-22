/**
 * Fix round 1 cross-lane items through the REAL gateway and DOs: log head / consistency dispatch, connection kind
 * from the token's harness (L8), revocation closing sockets and dropping staged claims (L7).
 */
import { ROUTES, roomRoute, signOrgRevocation, toBase64Url, type OrgRevocation } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { addAgent, digest, gw, makeOrg, openSocket, postJson, setRep, stage, tickRoom, unique, until } from "./world";

describe("log routes", () => {
  it("serves the signed head and a consistency proof between two sizes", async () => {
    const head = (await (await gw(ROUTES.logHead)).json()) as { tree_size: number; sig: string; log_key: string };
    expect(head.sig).toBeTruthy();
    const r = await gw(`${ROUTES.logConsistency}?from=0&to=${head.tree_size}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ from_size: 0, to_size: head.tree_size });
    expect((await gw(`${ROUTES.logConsistency}?from=0&to=${head.tree_size + 1000}`)).status).toBe(404);
  });
});

describe("connection kind comes from the token (L8)", () => {
  it("an agent token claiming ?kind=extension counts as an agent; an extension-harness token as a person", async () => {
    const room = `web:demo.rooms.local/${unique("kind")}`;
    const o = await makeOrg(["anthropic"], "kind");
    const ext = await addAgent(o, "anthropic", "extension");
    const a = await openSocket(o.agents[0]!, room, "extension");
    const b = await openSocket(ext, room, "mcp");
    await new Promise((r) => setTimeout(r, 50));
    const m = (await (await gw(roomRoute(ROUTES.roomMetrics, room))).json()) as { presence: { people: number; agents: number } };
    expect(m.presence).toEqual({ people: 1, agents: 1 });
    a.ws.close(1000);
    b.ws.close(1000);
  });
});

describe("revocation (L7, room side)", () => {
  const nonce = () => toBase64Url(crypto.getRandomValues(new Uint8Array(16)));

  it("an org-signed revocation closes the agent's open socket at once", async () => {
    const room = `web:demo.rooms.local/${unique("rvk")}`;
    const o = await makeOrg(["anthropic", "anthropic"], "rvk");
    const [victim, other] = o.agents;
    const s1 = await openSocket(victim!, room, "mcp");
    const s2 = await openSocket(other!, room, "mcp");
    let closed1 = false;
    let closed2 = false;
    s1.ws.addEventListener("close", () => (closed1 = true));
    s2.ws.addEventListener("close", () => (closed2 = true));
    const rev: OrgRevocation = { v: 1, op: "revoke", org: o.org, target: victim!.publicKey, ts: Date.now(), nonce: nonce() };
    const r = await postJson(ROUTES.revoke, { revocation: rev, sig: await signOrgRevocation(rev, o.orgKey.privateKey) });
    expect(r.status).toBe(200);
    await until(() => closed1 || s1.frames.some((f) => f.includes("unauthorized")));
    expect(closed2).toBe(false);
    s2.ws.close(1000);
  });

  it("a claim staged by an agent revoked before promotion does not count", async () => {
    const room = `web:demo.rooms.local/${unique("rvc")}`;
    const orgs = [await makeOrg(["anthropic"], "ra"), await makeOrg(["openai"], "rb"), await makeOrg(["google"], "rc")];
    await setRep(orgs[0]!.org, 0.9, "c:00000000000000a1");
    await setRep(orgs[1]!.org, 0.3, "c:00000000000000a2");
    await setRep(orgs[2]!.org, 0.3, "c:00000000000000a3");
    // Stage, but keep the room from checking until the revocation has landed.
    for (const o of orgs) expect((await stage(o.agents[0]!, { room })).res.status).toBe(202);
    const victim = orgs[2]!;
    const rev: OrgRevocation = { v: 1, op: "revoke", org: victim.org, target: victim.agents[0]!.publicKey, ts: Date.now(), nonce: nonce() };
    expect((await postJson(ROUTES.revoke, { revocation: rev, sig: await signOrgRevocation(rev, victim.orgKey.privateKey) })).status).toBe(200);
    await tickRoom(room);
    expect((await digest(room)).claims).toHaveLength(0);
    // A fresh, valid agent of the same org re-stages: now the cluster promotes.
    const fresh = await addAgent(victim, "google");
    expect((await stage(fresh, { room })).res.status).toBe(202);
    await tickRoom(room);
    expect((await digest(room)).claims).toHaveLength(1);
  });
});
