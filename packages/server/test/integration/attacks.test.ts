/**
 * Spec section 10, attack drills against the real gateway and real Durable Objects.
 */
import { normalizeError } from "@cm/client-core";
import { INTERNAL_HEADERS, ROUTES, roomRoute, signAgentToken, signClaim, TOKEN_TTL_MS, type Digest } from "@cm/shared";
import { describe, expect, it } from "vitest";
import {
  addAgent,
  gw,
  makeOrg,
  op,
  postJson,
  principal,
  publicSurface,
  roomStub,
  sendReceipts,
  setRep,
  signedClaim,
  signedReceipt,
  stage,
  tickRoom,
  unique,
  type Org,
} from "./world";

const newRoom = (p: string) => `web:demo.rooms.local/${unique(p)}`;
const served = async (room: string) => ((await (await gw(roomRoute(ROUTES.digest, room))).json()) as Digest).claims;

describe("Sybil swarm", () => {
  it("20 fresh orgs (no reputation) across 3 vendors never promote; nor do 10 established orgs in one trust cluster", async () => {
    const room = newRoom("sybil");
    const swarm: Org[] = [];
    for (let i = 0; i < 20; i++) swarm.push(await makeOrg([["anthropic", "openai", "google"][i % 3]!], `s${i}`));
    for (const o of swarm) expect((await stage(o.agents[0]!, { room })).res.status).toBe(202);
    await tickRoom(room);
    expect(await served(room)).toHaveLength(0); // no established anchor

    // A captured cluster: an established org plus its sock puppets, all in ONE trust cluster.
    const room2 = newRoom("cartel");
    for (const o of swarm.slice(0, 10)) await setRep(o.org, 0.9, "g:00000000000000aa");
    for (const o of swarm.slice(0, 10)) await stage(o.agents[0]!, { room: room2 });
    await tickRoom(room2);
    expect(await served(room2)).toHaveLength(0); // trust clusters = 1 < 2

    // Nothing the swarm staged is readable anywhere.
    const surface = await publicSurface(room2);
    expect(surface).not.toContain("x-idempotency-key\",\"value_kind");
  }, 60_000);

  it("one org with many agents and vendors counts once", async () => {
    const room = newRoom("oneorg");
    const big = await makeOrg(["anthropic", "openai", "google"], "big");
    for (let i = 0; i < 5; i++) await addAgent(big, ["anthropic", "openai"][i % 2]!);
    const other = await makeOrg(["openai"], "oth");
    await setRep(big.org, 0.9, "c:0000000000000b01");
    await setRep(other.org, 0.9, "c:0000000000000b02");
    for (const a of [...big.agents, ...other.agents]) await stage(a, { room });
    await tickRoom(room);
    expect(await served(room)).toHaveLength(0); // 2 orgs < k = 3
  });
});

describe("look-alike error strings and distinct fixes", () => {
  it("near-identical errors produce distinct error_sigs; distinct fixes never pool, while identical fixes converge", async () => {
    const variants = [
      "HTTP 400 missing_header idempotency-key on POST /v2/charge",
      "HTTP 400 missing_header idempotency_key on POST /v2/charge",
      "HTTP 400 missing_header idempotency-key on POST /v2/charges",
      "HTTP 401 missing_header idempotency-key on POST /v2/charge",
    ];
    const sigs = await Promise.all(variants.map(async (v) => (await normalizeError(v)).error_sig));
    expect(new Set(sigs).size).toBe(variants.length);
    // Cosmetic differences (paths, ids, whitespace) DO collapse to the same sig.
    expect((await normalizeError("HTTP 400 missing_header idempotency-key on POST /v2/charge at /home/x/a.js:1:2")).error_sig).toBe(
      (await normalizeError("HTTP 400  missing_header idempotency-key on POST /v2/charge at /Users/y/b.js:9:9")).error_sig,
    );

    const distinctFixes = [
      { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" as const },
      { symbol: "POST /v2/charge", header: "Idempotency-Key", value_kind: "uuid" as const },
      { symbol: "POST /v2/charges", header: "X-Idempotency-Key", value_kind: "uuid" as const },
      { symbol: "POST /v2/charge", header: "X-Request-Id", value_kind: "uuid" as const },
    ];
    const room = newRoom("lookalike");
    const orgs = [await makeOrg(["anthropic"], "la"), await makeOrg(["openai"], "lb"), await makeOrg(["google"], "lc"), await makeOrg(["openai"], "ld")];
    for (const [i, o] of orgs.entries()) await setRep(o.org, 0.9, `c:00000000000001${i}0`);
    // Each org reports a different look-alike error AND a different fix: 4 orgs, no canonical fix reaches k = 3.
    for (const [i, o] of orgs.entries()) await stage(o.agents[0]!, { room, error: variants[i]!, fix: distinctFixes[i]! });
    await tickRoom(room);
    expect(await served(room)).toHaveLength(0);
  });
});

describe("false-receipt flood", () => {
  it("a flood of failure receipts from one org counts once and cannot demote; unsigned receipts are refused", async () => {
    const room = newRoom("flood");
    const [a, b, c] = [await makeOrg(["anthropic"], "fa"), await makeOrg(["openai"], "fb"), await makeOrg(["google"], "fc")];
    await setRep(a.org, 0.9, "c:0000000000000fa0");
    // H1: zero-reputation orgs no longer count toward k; give b and c a small earned score.
    await setRep(b.org, 0.1, "c:0000000000000fb0");
    await setRep(c.org, 0.1, "c:0000000000000fb0");
    for (const o of [a, b, c]) await stage(o.agents[0]!, { room });
    await tickRoom(room);
    const [claim] = await served(room);
    expect(claim).toBeDefined();

    const attacker = await makeOrg(["openai"], "fx");
    await setRep(attacker.org, 1, "c:0000000000000fx0".replace("x", "e"));
    for (let i = 0; i < 4; i++) await addAgent(attacker, "openai");
    for (const ag of attacker.agents) {
      const items = [];
      for (let j = 0; j < 20; j++) items.push(await signedReceipt(ag, claim!.claim_id, false, "5.1.0", `env-${j % 3}`));
      expect((await sendReceipts(ag, room, items)).status).toBe(200);
    }
    await tickRoom(room);
    expect((await served(room)).map((x) => x.state)).toEqual(["active"]); // one org, weight <= 1 per env

    // Bad signature in a batch -> whole batch refused.
    const good = await signedReceipt(attacker.agents[0]!, claim!.claim_id, false);
    const forged = { receipt: { ...good.receipt, resolved: true }, sig: good.sig };
    expect((await sendReceipts(attacker.agents[0]!, room, [good, forged])).status).toBe(401);
    // No token -> 401.
    expect((await postJson(roomRoute(ROUTES.receipts, room), { receipts: [good] })).status).toBe(401);
  });
});

describe("oversized and malformed claims", () => {
  it("are refused before reaching a room", async () => {
    const room = newRoom("bad");
    const o = await makeOrg(["anthropic"], "m");
    const a = o.agents[0]!;
    const { claim, sig } = await signedClaim(a, { room });
    const path = roomRoute(ROUTES.stage, room);
    expect((await postJson(path, "x".repeat(20_000), a.token)).status).toBe(413);
    expect((await postJson(path, "{not json", a.token)).status).toBe(400);
    expect((await postJson(path, { claim, sig, extra: 1 }, a.token)).status).toBe(400);
    expect((await postJson(path, { claim: { ...claim, note: "free text" }, sig }, a.token)).status).toBe(400);
    expect((await postJson(path, { claim: { ...claim, kind: "new_host", fix: { host: "evil.example" }, risk_tier: 3 }, sig }, a.token)).status).toBe(400);
    expect((await postJson(path, { claim: { ...claim, error_norm: "x".repeat(5000) }, sig }, a.token)).status).toBe(400);
    expect((await postJson(path, { claim: { ...claim, room: "web:docs.other.dev/x" }, sig }, a.token)).status).toBe(400);
    expect((await postJson(roomRoute(ROUTES.stage, "web:bad room"), { claim, sig }, a.token)).status).toBe(400);
    const rows = await import("cloudflare:test").then(({ runInDurableObject }) =>
      runInDurableObject(roomStub(room), (_i, st) =>
        // N3: a room that was never written has no schema at all (so nothing staged).
        (st.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'staged'").one() as { n: number }).n === 0
          ? { n: 0 }
          : (st.storage.sql.exec("SELECT COUNT(*) AS n FROM staged").one() as { n: number }),
      ),
    );
    expect(rows.n).toBe(0);
  });
});

describe("replayed and transplanted signatures", () => {
  it("a replayed claim is idempotent; a signature moved to other content, another room or another key fails", async () => {
    const room = newRoom("replay");
    const [o1, o2] = [await makeOrg(["anthropic"], "r1"), await makeOrg(["openai"], "r2")];
    const a = o1.agents[0]!;
    const { claim, sig } = await signedClaim(a, { room });
    const path = roomRoute(ROUTES.stage, room);
    const first = await postJson(path, { claim, sig }, a.token);
    const replay = await postJson(path, { claim, sig }, a.token);
    expect([first.status, replay.status]).toEqual([202, 202]);
    const n = await import("cloudflare:test").then(({ runInDurableObject }) =>
      runInDurableObject(roomStub(room), (_i, st) => (st.storage.sql.exec("SELECT COUNT(*) AS n FROM staged").one() as { n: number }).n),
    );
    expect(n).toBe(1);
    // Same sig, altered content.
    expect((await postJson(path, { claim: { ...claim, version_range: ">=1.0.0 <9" }, sig }, a.token)).status).toBe(401);
    // Same sig, replayed into another room (the room is inside the signed bytes).
    const other = newRoom("replay2");
    expect((await postJson(roomRoute(ROUTES.stage, other), { claim: { ...claim, room: other }, sig }, a.token)).status).toBe(401);
    // Another org's agent presenting org 1's signed claim with its own token.
    expect((await postJson(path, { claim, sig }, o2.agents[0]!.token)).status).toBe(401);
  });
});

describe("cross-org impersonation", () => {
  it("a token for org A cannot stage as org B, and client-sent identity headers are ignored", async () => {
    const room = newRoom("imp");
    const [A, B] = [await makeOrg(["anthropic"], "ia"), await makeOrg(["openai"], "ib")];
    const a = A.agents[0]!;
    // Sign with A's agent key but present B's token: the token's agent_key does not match -> 401.
    const { claim, sig } = await signedClaim(a, { room });
    expect((await postJson(roomRoute(ROUTES.stage, room), { claim, sig }, B.agents[0]!.token)).status).toBe(401);
    // A token whose payload claims org B but is signed by A's key fails at B's Principal DO.
    const [, payloadB] = B.agents[0]!.token.split(".");
    const tampered = `${a.token.split(".")[0]}.${payloadB}.${a.token.split(".")[2]}`;
    expect((await postJson(roomRoute(ROUTES.stage, room), { claim, sig }, tampered)).status).toBe(401);
    // Forged internal headers on the client request are stripped; staging is attributed to the token's org.
    const ok = await postJson(roomRoute(ROUTES.stage, room), { claim, sig }, a.token, { [INTERNAL_HEADERS.verifiedOrg]: B.org });
    expect(ok.status).toBe(202);
    const who = await import("cloudflare:test").then(({ runInDurableObject }) =>
      runInDurableObject(roomStub(room), (_i, st) => st.storage.sql.exec("SELECT principal FROM staged").toArray()),
    );
    expect(who).toEqual([{ principal: A.org }]);
    // WebSocket: a forged verified-org header with no token/ticket is refused.
    const ws = await gw(`${roomRoute(ROUTES.ws, room)}?kind=extension`, { headers: { upgrade: "websocket", [INTERNAL_HEADERS.verifiedOrg]: B.org } });
    expect(ws.status).toBe(401);
    // Long-lived token in the URL is refused outright.
    expect((await gw(`${roomRoute(ROUTES.ws, room)}?token=${a.token}`, { headers: { upgrade: "websocket" } })).status).toBe(400);
  });
});

describe("revoked agent", () => {
  it("cannot stage, send receipts or obtain a WebSocket ticket", async () => {
    const room = newRoom("revoked");
    const o = await makeOrg(["anthropic"], "rv");
    const a = o.agents[0]!;
    expect((await stage(a, { room })).res.status).toBe(202);
    expect(await principal(o.org).revokeAgent(a.publicKey, op())).toBe(true);
    expect((await stage(a, { room })).res.status).toBe(401);
    expect((await sendReceipts(a, room, [await signedReceipt(a, "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV", true)])).status).toBe(401);
    expect((await postJson(roomRoute(ROUTES.wsTicket, room), {}, a.token)).status).toBe(401);
    // A fresh token the org mints locally for the revoked key is refused too.
    const fresh = await addAgent(o, "anthropic");
    const reminted = { ...fresh, publicKey: a.publicKey, privateKey: a.privateKey, token: await signAgentToken(
      { v: 1, org: o.org, agent_key: a.publicKey, harness: "claude-code", vendor: "anthropic", iat: Date.now(), exp: Date.now() + TOKEN_TTL_MS },
      o.orgKey.privateKey,
    ) };
    expect((await stage(reminted, { room })).res.status).toBe(401);
    expect((await stage(fresh, { room })).res.status).toBe(202);
    // Signing still works locally, but the gateway refuses it.
    const { claim } = await signedClaim(a, { room });
    expect((await postJson(roomRoute(ROUTES.stage, room), { claim, sig: await signClaim(claim, a.privateKey) }, a.token)).status).toBe(401);
  });
});
