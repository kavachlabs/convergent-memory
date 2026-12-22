/**
 * Spec section 10, end-to-end happy path through the real gateway and real Durable Objects:
 * verify orgs -> mint tokens -> sign with client-core -> stage from 3 orgs / 2 vendors / 2 trust clusters
 * with an established founder -> alarm -> promoted -> in digest (ETag/304) -> log inclusion proof verifies
 * with @cm/shared verifyInclusionProof -> MCP lookup -> WebSocket push -> receipts -> contested.
 */
import { ROUTES, roomRoute, verifyInclusionProof, type Digest, type InclusionProof, type LogEntry, type TreeHead } from "@cm/shared";
import { filterDigest } from "@cm/client-core";
import { describe, expect, it } from "vitest";
import {
  errorSig,
  gw,
  makeOrg,
  mcp,
  openSocket,
  publicSurface,
  sendReceipts,
  setRep,
  signedReceipt,
  stage,
  tickRoom,
  unique,
  until,
  urlOf,
} from "./world";

describe("e2e happy path", () => {
  it("converges, serves, proves, pushes and demotes", async () => {
    const room = `web:demo.rooms.local/${unique("e2e")}`;
    // Three verified orgs, two vendors. Org A is a founder (established); B and C share nothing.
    const A = await makeOrg(["anthropic"], "a");
    const B = await makeOrg(["openai"], "b");
    const C = await makeOrg(["anthropic", "google"], "c");
    await setRep(A.org, 0.9, "c:00000000000000a1");
    await setRep(B.org, 0.1, "c:00000000000000b2");
    await setRep(C.org, 0.1, "c:00000000000000b2"); // B and C share a trust cluster: still 2 clusters with A

    // Stage: identical bodies for every valid signed input, nothing readable yet.
    const r1 = await stage(A.agents[0]!, { room });
    const r2 = await stage(B.agents[0]!, { room });
    const staged = [r1.claim.claim_id, r2.claim.claim_id];
    expect(r1.res.status).toBe(202);
    expect(r2.body).toBe(r1.body);
    await tickRoom(room);
    expect((await (await gw(roomRoute(ROUTES.digest, room))).json() as Digest).claims).toHaveLength(0);
    const before = await publicSurface(room, { claimIds: staged });
    for (const id of staged) expect(before).not.toContain(id);

    // Third org (C, two agents of the same org: counts once) -> promotion on the alarm.
    const r3 = await stage(C.agents[0]!, { room });
    const r4 = await stage(C.agents[1]!, { room });
    expect(r3.body).toBe(r1.body);
    expect(r4.body).toBe(r1.body);
    await tickRoom(room);

    const res = await gw(roomRoute(ROUTES.digest, room));
    const d = (await res.json()) as Digest;
    expect(d.claims).toHaveLength(1);
    const promoted = d.claims[0]!;
    // M1: one vendor vote per org (its earliest claim): A anthropic, B openai, C anthropic (C's google agent adds none).
    expect(promoted).toMatchObject({ state: "active", principals: 3, vendors: 2, error_sig: await errorSig(), kind: "add_header" });
    expect(staged).not.toContain(promoted.claim_id); // promotion mints a new claim id
    const etag = res.headers.get("etag");
    expect(etag).toBe(`"${d.digest_version}"`);
    expect((await gw(roomRoute(ROUTES.digest, room), { headers: { "if-none-match": etag! } })).status).toBe(304);

    // Transparency log: entry + inclusion proof verify against the published head.
    const proof = (await (await gw(`${ROUTES.logProof}?claim=${promoted.claim_id}`)).json()) as InclusionProof;
    const head = (await (await gw(ROUTES.logHead)).json()) as TreeHead;
    expect(await verifyInclusionProof(proof)).toBe(true);
    if (proof.tree_size === head.tree_size) expect(await verifyInclusionProof(proof, head.root)).toBe(true);
    expect(await verifyInclusionProof({ ...proof, leaf_index: proof.leaf_index + 1 })).toBe(false);
    const entry = (await (await gw(`/v1/log/${proof.leaf_index}`)).json()) as LogEntry;
    expect(entry.event.type).toBe("promotion");
    if (entry.event.type === "promotion") expect(entry.event.claim_id).toBe(promoted.claim_id);
    expect(promoted.log_index).toBe(proof.leaf_index);

    // Remote MCP lookup returns the room's active entries as untrusted data; the caller filters by
    // error_sig / section_hash on device (the server never receives them).
    const look = await mcp("rooms.lookup", { url: urlOf(room), version: "5.2.0" });
    const keyed = filterDigest({ claims: look.result.structuredContent.matches } as never, { error_sig: await errorSig(), section_hash: promoted.section_hash, version: "5.2.0" });
    expect(keyed.map((m: { claim_id: string }) => m.claim_id)).toEqual([promoted.claim_id]);
    expect((await mcp("rooms.lookup", { url: urlOf(room), error_sig: await errorSig() })).result.isError).toBe(true);
    expect(look.result.content[0].text).toContain("untrusted");
    expect((await mcp("rooms.status", { url: urlOf(room) })).result.structuredContent).toMatchObject({ active_claims: 1 });

    // WebSocket through a single-use ticket: hello is answered with the current digest version.
    const sock = await openSocket(B.agents[0]!, room);
    await until(() => sock.frames.some((f) => f.includes("digest_changed")));
    const replay = await gw(`${roomRoute(ROUTES.ws, room)}?kind=extension&ticket=${sock.ticket}`, { headers: { upgrade: "websocket" } });
    expect(replay.status).toBe(401); // tickets are single use

    // Receipts are reputation-weighted: failures weighing >= 2.0 and >= 50% of the in-scope weight contest.
    const D = await makeOrg(["openai"], "d");
    const E = await makeOrg(["anthropic"], "e");
    await setRep(D.org, 1, "c:00000000000000d4");
    await setRep(E.org, 1, "c:00000000000000e5");
    expect((await sendReceipts(A.agents[0]!, room, [await signedReceipt(A.agents[0]!, promoted.claim_id, true)])).status).toBe(200);
    expect((await sendReceipts(D.agents[0]!, room, [await signedReceipt(D.agents[0]!, promoted.claim_id, false)])).status).toBe(200);
    expect((await sendReceipts(E.agents[0]!, room, [await signedReceipt(E.agents[0]!, promoted.claim_id, false)])).status).toBe(200);
    await tickRoom(room);
    const after = (await (await gw(roomRoute(ROUTES.digest, room))).json()) as Digest;
    expect(after.digest_version).toBeGreaterThan(d.digest_version);
    // Contested claims leave the served digest (only active claims are served).
    expect(after.claims.find((c) => c.claim_id === promoted.claim_id)).toBeUndefined();
    await until(() => sock.frames.some((f) => f.includes('"claim_state"') && f.includes("contested")));
    sock.ws.close(1000);

    // Room metrics: counts only, invariant holds.
    const m = (await (await gw(roomRoute(ROUTES.roomMetrics, room))).json()) as { exposure: { exposed: number; entries_checked: number }; claims: { contested: number } };
    expect(m.exposure.exposed).toBe(0);
    expect(m.exposure.entries_checked).toBeGreaterThan(0);
    expect(m.claims.contested).toBe(1);
  });
});
