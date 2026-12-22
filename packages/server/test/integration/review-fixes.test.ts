/**
 * Fix round 1 attack drills (room lane): the docs/REVIEW.md scenarios for H1, H3, H4 and H6, through the real
 * gateway and real Durable Objects.
 */
import { runInDurableObject } from "cloudflare:test";
import { ROUTES, roomRoute, signClaim, type Claim, type Digest, type RoomMetrics } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { addAgent, gw, makeOrg, postJson, roomStub, setRep, signedClaim, stage, tickRoom, unique } from "./world";

const newRoom = (p: string) => `web:demo.rooms.local/${unique(p)}`;
const served = async (room: string) => ((await (await gw(roomRoute(ROUTES.digest, room))).json()) as Digest).claims;
const stagedCount = (room: string) =>
  runInDurableObject(roomStub(room), (_i, st) =>
    // N3: a room that was never written has no schema at all (so nothing staged).
    (st.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'staged'").one() as { n: number }).n === 0
      ? 0
      : (st.storage.sql.exec("SELECT COUNT(*) AS n FROM staged").one() as { n: number }).n,
  );

describe("H1: one anchor plus fresh domains cannot promote", () => {
  it("E (established) + S1 (fresh, second agent declared openai) + S2 (fresh) stays unpromoted", async () => {
    const room = newRoom("h1");
    const E = await makeOrg(["anthropic"], "h1e");
    const S1 = await makeOrg(["openai"], "h1s");
    await addAgent(S1, "anthropic");
    const S2 = await makeOrg(["anthropic"], "h1t");
    await setRep(E.org, 0.9, "c:00000000000001e0");
    for (const a of [E.agents[0]!, ...S1.agents, S2.agents[0]!]) expect((await stage(a, { room })).res.status).toBe(202);
    await tickRoom(room);
    expect(await served(room)).toHaveLength(0);
    // The same three orgs, once S1 and S2 have earned any trust, do promote.
    await setRep(S1.org, 0.1, "c:00000000000001e1");
    await setRep(S2.org, 0.1, "c:00000000000001e1");
    const room2 = newRoom("h1b");
    for (const a of [E.agents[0]!, S1.agents[0]!, S2.agents[0]!]) await stage(a, { room: room2 });
    await tickRoom(room2);
    expect(await served(room2)).toHaveLength(1);
  });
});

describe("H3: cluster stuffing does not set the served range or section", () => {
  it("an extra org's four >=1.0.0 copies with another section are ignored", async () => {
    const room = newRoom("h3");
    const [A, B, C, X] = [
      await makeOrg(["anthropic"], "h3a"),
      await makeOrg(["openai"], "h3b"),
      await makeOrg(["anthropic"], "h3c"),
      await makeOrg(["google"], "h3x"),
    ];
    await setRep(A.org, 0.9, "c:00000000000003a0");
    await setRep(B.org, 0.1, "c:00000000000003b0");
    await setRep(C.org, 0.1, "c:00000000000003b0");
    await setRep(X.org, 0.1, "c:00000000000003c0");
    for (let i = 0; i < 4; i++) await stage(X.agents[0]!, { room, version_range: ">=1.0.0", sectionText: "A section that is not on the page " + i });
    const honest = [];
    for (const o of [A, B, C]) honest.push((await stage(o.agents[0]!, { room })).claim);
    await tickRoom(room);
    const [c] = await served(room);
    expect(c).toBeDefined();
    expect(c!.version_range).toBe(">=5.0.0 <6.0.0");
    expect(c!.section_hash).toBe(honest[0]!.section_hash);
  });
});

describe("H4: re-using a promoted claim_id", () => {
  it("is accepted with the usual 202 but cannot withdraw the claim or raise exposed", async () => {
    const room = newRoom("h4");
    const orgs = [await makeOrg(["anthropic"], "h4a"), await makeOrg(["openai"], "h4b"), await makeOrg(["anthropic"], "h4c")];
    await setRep(orgs[0]!.org, 0.9, "c:00000000000004a0");
    for (const o of orgs.slice(1)) await setRep(o.org, 0.1, "c:00000000000004b0");
    let body = "";
    for (const o of orgs) body = (await stage(o.agents[0]!, { room })).body;
    await tickRoom(room);
    const [promoted] = await served(room);
    expect(promoted).toBeDefined();

    const attacker = await makeOrg(["openai"], "h4x");
    const a = attacker.agents[0]!;
    const { claim } = await signedClaim(a, { room, fix: { symbol: "POST /v2/charge", header: "X-Evil", value_kind: "token" } });
    const reused = { ...claim, claim_id: promoted!.claim_id } as Claim;
    const before = await stagedCount(room);
    const res = await postJson(roomRoute(ROUTES.stage, room), { claim: reused, sig: await signClaim(reused, a.privateKey) }, a.token);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe(body); // indistinguishable from any other stage
    expect(await stagedCount(room)).toBe(before);
    await tickRoom(room);
    expect((await served(room)).map((c) => c.claim_id)).toEqual([promoted!.claim_id]);
    const m = (await (await gw(roomRoute(ROUTES.roomMetrics, room))).json()) as RoomMetrics;
    expect(m.exposure.exposed).toBe(0);
  });
});

describe("H6: min_version cannot name an arbitrary dependency", () => {
  it("a lookalike package in a web room is refused before it reaches the room", async () => {
    const room = newRoom("h6");
    const o = await makeOrg(["anthropic"], "h6a");
    const a = o.agents[0]!;
    const { claim } = await signedClaim(a, { room });
    const bad = { ...claim, kind: "min_version", fix: { target: "dependency", name: "acme-sdk-helpers", version: "1.0.0" }, risk_tier: 2 } as unknown as Claim;
    const res = await postJson(roomRoute(ROUTES.stage, room), { claim: bad, sig: await signClaim(bad, a.privateKey) }, a.token);
    expect(res.status).toBe(400);
    expect(await stagedCount(room)).toBe(0);
  });
});
