import { beforeEach, describe, expect, it } from "vitest";
import { INTERNAL_HEADERS, clientKindFor, peekAgentToken, signAgentToken } from "@cm/shared";
import { handleRequest, metrics, verifyLimiters } from "../../src/gateway";
import { CLAIM_ID, H1, H2, ROOM_ID, claim, ctx, enc, get, makeWorld, post, sign, signRcpt, type World } from "./harness";
import { emitEvent } from "../../src/adapters/events";
import { callModel } from "../../src/adapters/model";
import { getDigestCached, purgeDigest } from "../../src/adapters/cache";

let w: World;
beforeEach(async () => {
  metrics.reset();
  verifyLimiters.reset();
  w = await makeWorld("workerd");
});
const call = (req: Request) => handleRequest(req, w.env, ctx());
const stagePath = `/v1/rooms/${enc(ROOM_ID)}/stage`;

describe("routing", () => {
  it("healthz, 404, 405, CORS preflight", async () => {
    expect(await (await call(get("/v1/healthz"))).json()).toEqual({ ok: true });
    expect((await call(get("/nope"))).status).toBe(404);
    expect((await call(get(stagePath))).status).toBe(405);
    expect((await call(post("/v1/healthz", {}))).status).toBe(405);
    const o = await call(new Request("https://gw.test/v1/healthz", { method: "OPTIONS" }));
    expect(o.status).toBe(204);
  });

  it("rejects an invalid room id", async () => {
    const r = await call(get(`/v1/rooms/${enc("web:bad room")}/digest`));
    expect(r.status).toBe(400);
  });
});

describe("auth", () => {
  it("401 without a token, with garbage, with a forged token", async () => {
    const c = claim();
    const sig = await sign(w, c);
    expect((await call(post(stagePath, { claim: c, sig }))).status).toBe(401);
    expect((await call(post(stagePath, { claim: c, sig }, "garbage"))).status).toBe(401);
    const forged = w.token.slice(0, -4) + "AAAA";
    expect((await call(post(stagePath, { claim: c, sig }, forged))).status).toBe(401);
    expect(w.calls.room).toEqual([]);
  });

  it("401 when the claim is signed with another key", async () => {
    const c = claim();
    const other = (await import("@cm/shared")).signClaim;
    const bad = await other(c, (await (await import("@cm/shared")).generateKeyPair()).privateKey);
    const r = await call(post(stagePath, { claim: c, sig: bad }, w.token));
    expect(r.status).toBe(401);
    expect(w.calls.room).toEqual([]);
  });

  it("receipts need a valid signature", async () => {
    const receipt = { claim_id: CLAIM_ID, resolved: true, version: "5.1.0", env_hash: H1, at: Date.now() };
    const bad = "A".repeat(86);
    const r = await call(post(`/v1/rooms/${enc(ROOM_ID)}/receipts`, { receipts: [{ receipt, sig: bad }] }, w.token));
    expect(r.status).toBe(401);
  });
});

describe("stage", () => {
  it("202 accepted, calls quota then room.stage with a deterministic opId", async () => {
    const c = claim();
    const sig = await sign(w, c);
    const r = await call(post(stagePath, { claim: c, sig }, w.token));
    expect(r.status).toBe(202);
    expect(await r.json()).toEqual({ status: "accepted" });
    const q = w.calls.principal.find((x) => x.method === "chargeQuota")!;
    const s = w.calls.room.find((x) => x.method === "stage")!;
    expect(q.args[2]).toBe(s.args[1]);
    expect(s.args[1]).toMatch(/^op_/);
    const sc = s.args[0] as { agent_key: string; agent: { org: string } };
    expect(sc.agent_key).toBe(w.agentKeys.publicKey);
    expect(sc.agent.org).toBe("gh:acme");
  });

  it("response is byte-identical regardless of room state", async () => {
    const c = claim();
    const sig = await sign(w, c);
    const a = await call(post(stagePath, { claim: c, sig }, w.token));
    const c2 = claim({ claim_id: "clm_01J0000000000000000000001Z".replace("1Z", "ZZ") });
    const sig2 = await sign(w, c2);
    w.state.digestVersion = 99;
    const b = await call(post(stagePath, { claim: c2, sig: sig2 }, w.token));
    expect(b.status).toBe(a.status);
    expect(await b.text()).toBe(await a.text());
  });

  it("retries the DO once with the same opId", async () => {
    w.state.failOnce = true;
    const c = claim();
    const r = await call(post(stagePath, { claim: c, sig: await sign(w, c) }, w.token));
    expect(r.status).toBe(202);
    const stages = w.calls.room.filter((x) => x.method === "stage");
    expect(stages).toHaveLength(2);
    expect(stages[0]!.args[1]).toBe(stages[1]!.args[1]);
  });

  it("429 when quota is exhausted, 503 when the room is down", async () => {
    const c = claim();
    const sig = await sign(w, c);
    w.state.quotaOk = false;
    expect((await call(post(stagePath, { claim: c, sig }, w.token))).status).toBe(429);
    w.state.quotaOk = true;
    w.env.ROOM.get = (() => ({ stage: async () => { throw new Error("down"); } })) as never;
    expect((await call(post(stagePath, { claim: c, sig }, w.token))).status).toBe(503);
  });

  it("validation: room mismatch, unknown field, tier3, bad json, oversize", async () => {
    const c = claim();
    const sig = await sign(w, c);
    const other = `/v1/rooms/${enc("web:docs.stripe.com/other")}/stage`;
    expect((await call(post(other, { claim: c, sig }, w.token))).status).toBe(400);
    expect((await call(post(stagePath, { claim: c, sig, extra: 1 }, w.token))).status).toBe(400);
    expect((await call(post(stagePath, { claim: { ...c, kind: "exec_step" }, sig }, w.token))).status).toBe(400);
    expect((await call(post(stagePath, "{nope", w.token))).status).toBe(400);
    const big = await call(post(stagePath, "x".repeat(9000), w.token));
    expect(big.status).toBe(413);
    // Chunked / no content-length oversize is also refused.
    const stream = new ReadableStream({ start(ctl) { ctl.enqueue(new TextEncoder().encode("y".repeat(9000))); ctl.close(); } });
    const chunked = new Request("https://gw.test" + stagePath, {
      method: "POST",
      headers: { authorization: "Bearer " + w.token },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect((await call(chunked)).status).toBe(413);
    expect(w.calls.room).toEqual([]);
  });
});

describe("receipts", () => {
  it("200 ok, forwards verified Receipt[] to the room", async () => {
    const receipt = { claim_id: CLAIM_ID, resolved: true, version: "5.1.0", env_hash: H1, at: Date.now() };
    const sig = await signRcpt(w, receipt);
    const r = await call(post(`/v1/rooms/${enc(ROOM_ID)}/receipts`, { receipts: [{ receipt, sig }] }, w.token));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: "ok" });
    const batch = w.calls.room[0]!.args[0] as { sig: string; agent_key: string }[];
    expect(batch[0]!.agent_key).toBe(w.agentKeys.publicKey);
    expect(w.calls.principal.find((x) => x.method === "chargeQuota")!.args.slice(0, 2)).toEqual(["receipt", 1]);
  });
});

describe("digest", () => {
  it("GET digest returns the room digest (no cache on workerd adapter without Cache API is fine)", async () => {
    const r = await call(get(`/v1/rooms/${enc(ROOM_ID)}/digest`));
    expect(r.status).toBe(200);
    expect((await r.json() as { digest_version: number }).digest_version).toBe(3);
    expect((await call(get(`/v1/rooms/${enc(ROOM_ID)}/digest?v=abc`))).status).toBe(400);
  });

  it("decodes the percent-encoded room id, sends ETag and answers If-None-Match with 304", async () => {
    const room = "web:docs.stripe.com/etag";
    const path = `/v1/rooms/${enc(room)}/digest`;
    const r = await call(get(path));
    expect(r.headers.get("etag")).toBe('"3"');
    expect(w.roomName).toContain(room);
    const nm = await call(get(path, { "if-none-match": '"3"' }));
    expect(nm.status).toBe(304);
    expect(nm.headers.get("etag")).toBe('"3"');
    expect(await nm.text()).toBe("");
    const weak = await call(get(path, { "if-none-match": 'W/"2", W/"3"' }));
    expect(weak.status).toBe(304);
    const changed = await call(get(path, { "if-none-match": '"2"' }));
    expect(changed.status).toBe(200);
    expect(metrics.snapshot().counters.digest_not_modified).toBe(2);
    expect((await call(get(`/v1/rooms/%E0%A4%A/digest`))).status).toBe(400); // malformed escape
    await purgeDigest(w.env, room, 3);
  });

  it("M8: versioned digests are never immutable; they have a bounded max-age and revalidate", async () => {
    const path = `/v1/rooms/${enc(ROOM_ID)}/digest?v=3`;
    const r = await call(get(path));
    expect(r.status).toBe(200);
    const cc = r.headers.get("cache-control")!;
    expect(cc).not.toContain("immutable");
    expect(cc).toContain("max-age=60");
    expect(cc).toContain("must-revalidate");
    expect(r.headers.get("etag")).toBe('"3"');
  });

  it("status and room metrics routes serve counts only and the snapshot never lists rooms", async () => {
    const s = await call(get(`/v1/rooms/${enc(ROOM_ID)}/status`));
    expect(await s.json()).toEqual({ room: ROOM_ID, agents_seen_week: 4, active_claims: 1 });
    const m = (await (await call(get(`/v1/rooms/${enc(ROOM_ID)}/metrics`))).json()) as { exposure: { exposed: number } };
    expect(m.exposure.exposed).toBe(0);
    expect("rooms" in metrics.snapshot()).toBe(false);
  });

  it("M4: rooms outside the published allowlist are 404 on every room route, before any DO is touched", async () => {
    const bad = enc("web:docs.not-allowlisted.dev/x");
    const before = w.calls.room.length;
    for (const a of ["digest", "status", "metrics", "ws-ticket", "ws"]) {
      const r = await call(a === "ws-ticket" ? post(`/v1/rooms/${bad}/${a}`, {}, w.token) : get(`/v1/rooms/${bad}/${a}`, { upgrade: "websocket" }));
      expect(r.status, a).toBe(404);
    }
    for (const a of ["stage", "receipts"]) expect((await call(post(`/v1/rooms/${bad}/${a}`, {}, w.token))).status, a).toBe(404);
    expect((await call(get(`/v1/rooms/${enc("pkg:npm/left-pad")}/status`))).status).toBe(404);
    expect((await call(get(`/v1/rooms/${enc("cli:rm")}/digest`))).status).toBe(404);
    expect(w.calls.room.length).toBe(before);
  });

  it("M4: status is cached at the gateway (cloudflare adapter) and served without waking the room", async () => {
    const cw = await makeWorld("cloudflare");
    const room = "web:docs.stripe.com/status-cache";
    const url = `/v1/rooms/${enc(room)}/status`;
    await new Promise((r) => setTimeout(r, 20));
    await purgeDigest(cw.env, room, 0);
    const r1 = await handleRequest(get(url), cw.env, ctx());
    expect(r1.headers.get("x-cm-cache")).toBe("miss");
    await new Promise((r) => setTimeout(r, 20));
    const before = cw.calls.room.length;
    const r2 = await handleRequest(get(url), cw.env, ctx());
    expect(r2.headers.get("x-cm-cache")).toBe("hit");
    expect(cw.calls.room.length).toBe(before);
    expect(await r2.json()).toEqual(await r1.json());
    await purgeDigest(cw.env, room, 0);
  });

  it("M4: unauthenticated reads are rate limited per IP", async () => {
    const from = (ip: string) => call(get(`/v1/rooms/${enc(ROOM_ID)}/status`, { "x-forwarded-for": ip }));
    let limited = 0;
    for (let i = 0; i < 130; i++) if ((await from("10.9.9.9")).status === 429) limited++;
    expect(limited).toBeGreaterThan(0);
    const r = await from("10.9.9.9");
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await from("10.9.9.10")).status).toBe(200); // another IP is unaffected
  });

  it("cache hit does not call the DO", async () => {
    const cw = await makeWorld("cloudflare");
    await new Promise((r) => setTimeout(r, 20)); // let earlier tests' waitUntil'd puts land
    await purgeDigest(cw.env, ROOM_ID, 3);
    const url = `/v1/rooms/${enc(ROOM_ID)}/digest`;
    const r1 = await handleRequest(get(url), cw.env, ctx());
    expect(r1.headers.get("x-cm-cache")).toBe("miss");
    await new Promise((r) => setTimeout(r, 20)); // waitUntil'd puts
    const before = cw.calls.room.length;
    const r2 = await handleRequest(get(url), cw.env, ctx());
    expect(r2.headers.get("x-cm-cache")).toBe("hit");
    expect(cw.calls.room.length).toBe(before);
    expect(await r2.json()).toEqual(await r1.json());
    const snap = metrics.snapshot();
    expect(snap.counters.digest_cache_hit).toBe(1);
    expect(snap.cache_hit_rate).toBe(0.5);
    // purge drops it again
    await purgeDigest(cw.env, ROOM_ID, 3);
    const r3 = await handleRequest(get(url), cw.env, ctx());
    expect(r3.headers.get("x-cm-cache")).toBe("miss");
  });

  it("does not cache an older digest under a newer requested version", async () => {
    const cw = await makeWorld("cloudflare");
    const room = "web:docs.stripe.com/versioned";
    let loads = 0;
    const load = async () => (loads++, { ...(await import("./harness")).digest(3), room });
    await getDigestCached(cw.env, room, 5, load);
    const again = await getDigestCached(cw.env, room, 5, load);
    expect(again.hit).toBe(false); // v5 entry was not stored
    await purgeDigest(cw.env, room, 3);
  });
});

describe("N13: explicit future version", () => {
  it("serves cached latest (true version) without waking the room when ?v is above it", async () => {
    const cw = await makeWorld("cloudflare");
    const room = "web:docs.stripe.com/future-v";
    let loads = 0;
    const load = async () => (loads++, { ...(await import("./harness")).digest(3), room });
    await getDigestCached(cw.env, room, undefined, load); // populates latest = v3
    expect(loads).toBe(1);
    const r = await getDigestCached(cw.env, room, 99, load);
    expect(loads).toBe(1);
    expect(r.hit).toBe(true);
    expect(r.digest_version).toBe(3);
    // v == latest version or older still loads normally when not cached
    const eq = await getDigestCached(cw.env, room, 3, load);
    expect(eq.digest_version).toBe(3);
    await purgeDigest(cw.env, room, 3);
    // after the purge there is no cached latest: the room is asked
    await getDigestCached(cw.env, room, 99, load);
    expect(loads).toBe(2);
    // R9: ?v=N where N === latest + 1 must NOT take the latest shortcut (never serve N-1 for ?v=N).
    const missNPlus1 = await getDigestCached(cw.env, room, 4, load);
    expect(loads).toBe(3);
    expect(missNPlus1.hit).toBe(false);
    await purgeDigest(cw.env, room, 3);
  });
});

describe("websocket", () => {
  const wsPath = `/v1/rooms/${enc(ROOM_ID)}/ws`;
  it("426 without upgrade, 401 without token", async () => {
    expect((await call(get(wsPath))).status).toBe(426);
    expect((await call(get(wsPath, { upgrade: "websocket" }))).status).toBe(401);
  });

  it("forwards verified identity (shared INTERNAL_HEADERS) and strips client x-cm-* headers", async () => {
    const r = await call(
      get(`${wsPath}?kind=extension`, {
        upgrade: "websocket",
        [INTERNAL_HEADERS.verifiedOrg]: "gh:evil",
        [INTERNAL_HEADERS.wsTicket]: "x".repeat(43),
        [INTERNAL_HEADERS.client]: "extension",
        "x-cm-anything": "1",
        authorization: "Bearer " + w.token,
      }),
    );
    expect(r.status).toBe(200);
    const fwd = w.calls.roomFetch[0]!;
    expect(fwd.headers.get(INTERNAL_HEADERS.verifiedOrg)).toBe("gh:acme");
    // L8: the token's harness is "claude-code", so the connection is an agent ("mcp") whatever ?kind= claims.
    expect(fwd.headers.get(INTERNAL_HEADERS.client)).toBe("mcp");
    expect(fwd.headers.get(INTERNAL_HEADERS.verifiedHarness)).toBe("claude-code");
    expect(fwd.headers.get(INTERNAL_HEADERS.verifiedVendor)).toBe("anthropic");
    expect(fwd.headers.get(INTERNAL_HEADERS.verifiedAgentKey)).toBe(w.agentKeys.publicKey);
    const peek = peekAgentToken(w.token);
    if (!peek.ok) throw new Error("test token does not peek");
    const { payload } = peek.value;
    expect(fwd.headers.get(INTERNAL_HEADERS.verifiedIat)).toBe(String(payload.iat));
    expect(fwd.headers.get(INTERNAL_HEADERS.verifiedExp)).toBe(String(payload.exp));
    expect(fwd.headers.get(INTERNAL_HEADERS.room)).toBe(ROOM_ID);
    expect(fwd.headers.get(INTERNAL_HEADERS.wsTicket)).toBeNull();
    expect(fwd.headers.get("x-cm-anything")).toBeNull();
    expect(fwd.headers.get("authorization")).toBeNull();
    expect(new URL(fwd.url).search).toBe("");
    expect(fwd.headers.get("upgrade")).toBe("websocket");
  });

  it("derives the connection kind from the token's harness; ?kind= can only lower it to dashboard (L8)", async () => {
    const now = Date.now();
    const mint = (harness: string) =>
      signAgentToken(
        { v: 1, org: w.org, agent_key: w.agentKeys.publicKey, harness, vendor: "anthropic", iat: now, exp: now + 3600_000 },
        w.orgKeys.privateKey,
      );
    const kindFor = async (token: string, query: string) => {
      w.calls.roomFetch.length = 0;
      expect((await call(get(`${wsPath}${query}`, { upgrade: "websocket", authorization: "Bearer " + token }))).status).toBe(200);
      return w.calls.roomFetch[0]!.headers.get(INTERNAL_HEADERS.client);
    };
    const ext = await mint("extension");
    expect(await kindFor(ext, "")).toBe("extension");
    expect(await kindFor(ext, "?kind=mcp")).toBe("extension");
    expect(await kindFor(ext, "?kind=dashboard")).toBe("dashboard");
    expect(await kindFor(await mint("extension-firefox"), "")).toBe("extension");
    expect(await kindFor(await mint("dashboard"), "?kind=extension")).toBe("dashboard");
    expect(await kindFor(w.token, "")).toBe("mcp");
    expect(await kindFor(w.token, "?kind=extension")).toBe("mcp");
    expect(clientKindFor(null, "extension")).toBe("dashboard"); // unauthenticated: least privileged
  });

  it("never accepts a token in the query string", async () => {
    const r = await call(get(`${wsPath}?kind=extension&token=${w.token}`, { upgrade: "websocket" }));
    expect(r.status).toBe(400);
    expect(w.calls.roomFetch).toHaveLength(0);
  });

  it("ws-ticket: bearer required, issued by the room, then ?ticket= is forwarded for the room to consume", async () => {
    const tPath = `/v1/rooms/${enc(ROOM_ID)}/ws-ticket`;
    expect((await call(post(tPath, {}))).status).toBe(401);
    expect((await call(get(tPath))).status).toBe(405);
    const r = await call(post(tPath, {}, w.token));
    expect(r.status).toBe(200);
    const { ticket } = (await r.json()) as { ticket: string };
    const issue = w.calls.room.find((c) => c.method === "issueWsTicket")!;
    expect(issue.args[0]).toEqual({ org: "gh:acme", harness: "claude-code", vendor: "anthropic" });
    expect(issue.args[1]).toBe(w.agentKeys.publicKey);
    // The ticket carries the token's times, so the room can close the socket at expiry (L7).
    const times = issue.args[2] as { iat: number; exp: number };
    expect(times.exp - times.iat).toBe(3600_000);
    const up = await call(get(`${wsPath}?kind=extension&ticket=${ticket}`, { upgrade: "websocket" }));
    expect(up.status).toBe(200);
    const fwd = w.calls.roomFetch[0]!;
    expect(fwd.headers.get(INTERNAL_HEADERS.wsTicket)).toBe(ticket);
    expect(fwd.headers.get(INTERNAL_HEADERS.verifiedOrg)).toBeNull();
    // Ticket path: the room derives the kind from the ticket's harness; the gateway forwards no claimed kind...
    expect(fwd.headers.get(INTERNAL_HEADERS.client)).toBeNull();
    // ...except a downgrade to dashboard.
    await call(get(`${wsPath}?kind=dashboard&ticket=${ticket}`, { upgrade: "websocket" }));
    expect(w.calls.roomFetch[1]!.headers.get(INTERNAL_HEADERS.client)).toBe("dashboard");
    expect(new URL(fwd.url).search).toBe("");
    expect((await call(get(`${wsPath}?ticket=short`, { upgrade: "websocket" }))).status).toBe(401);
  });

  it("rejects an unknown client kind", async () => {
    const r = await call(get(`${wsPath}?kind=hax`, { upgrade: "websocket", authorization: "Bearer " + w.token }));
    expect(r.status).toBe(400);
  });
});

describe("log head / consistency and the internal rooms route", () => {
  it("GET /v1/log/head is the signed head; 503 (not 500) without LOG_SIGNING_KEY", async () => {
    const r = await call(get("/v1/log/head"));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ tree_size: 5, sig: "S".repeat(86) });
    w.state.noLogKey = true;
    const down = await call(get("/v1/log/head"));
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: "unavailable" });
    expect((await call(get("/v1/log/consistency?from=1&to=3"))).status).toBe(503);
  });

  it("GET /v1/log/consistency validates sizes, 404 beyond the tree, immutable cache", async () => {
    const r = await call(get("/v1/log/consistency?from=2&to=5"));
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("immutable");
    expect(await r.json()).toMatchObject({ from_size: 2, to_size: 5 });
    expect(w.calls.log).toEqual([{ method: "consistency", args: [2, 5] }]);
    expect((await call(get("/v1/log/consistency?from=2&to=9"))).status).toBe(404);
    expect((await call(get("/v1/log/consistency?from=x&to=3"))).status).toBe(400);
    expect((await call(get("/v1/log/consistency?from=4&to=3"))).status).toBe(400);
    expect((await call(post("/v1/log/consistency?from=1&to=2", {}))).status).toBe(405);
  });

  it("/v1/internal/rooms/* is dispatched to the rooms RPC handler: 404 without ROOMS_RPC_TOKEN, 401 on a bad token", async () => {
    expect((await call(post("/v1/internal/rooms/failureStats", { args: [] }))).status).toBe(404);
    (w.env as { ROOMS_RPC_TOKEN?: string }).ROOMS_RPC_TOKEN = "r".repeat(40);
    expect((await call(post("/v1/internal/rooms/failureStats", { args: [] }, "wrong"))).status).toBe(401);
    expect((await call(post("/v1/internal/rooms/nope", { args: [] }, "r".repeat(40)))).status).toBe(404);
  });

  it("N9: INTERNAL_ALLOWED_IPS restricts /v1/internal/rooms/* to the LB-appended source (cf-connecting-ip is ignored)", async () => {
    (w.env as { ROOMS_RPC_TOKEN?: string }).ROOMS_RPC_TOKEN = "r".repeat(40);
    (w.env as { INTERNAL_ALLOWED_IPS?: string }).INTERNAL_ALLOWED_IPS = "198.51.100.60, 10.0.0.0/8";
    // A wrong bearer distinguishes "reached the handler" (401) from "source refused" (404).
    const from = (h: Record<string, string>) => call(post("/v1/internal/rooms/failureStats", { args: [] }, "wrong", h));
    expect((await from({})).status).toBe(404);
    expect((await from({ "x-forwarded-for": "203.0.113.9" })).status).toBe(404);
    expect((await from({ "x-forwarded-for": "198.51.100.60", "cf-connecting-ip": "203.0.113.9" })).status).toBe(401); // listed source
    expect((await from({ "x-forwarded-for": "198.51.100.60, 203.0.113.9" })).status).toBe(404); // last entry counts
    expect((await from({ "x-forwarded-for": "203.0.113.9, 198.51.100.60" })).status).toBe(401); // spoofed prefix is harmless
    expect((await from({ "x-forwarded-for": "10.9.8.7" })).status).toBe(401); // CIDR
    expect((await from({ "x-forwarded-for": "11.0.0.1" })).status).toBe(404);
    // R13: IPv6 CIDR and fail-closed without TRUSTED_PROXIES
    (w.env as { INTERNAL_ALLOWED_IPS?: string }).INTERNAL_ALLOWED_IPS = "2001:db8:1::/48";
    expect((await from({ "x-forwarded-for": "2001:0db8:0001::42" })).status).toBe(401);
    expect((await from({ "x-forwarded-for": "2001:db8:2::42" })).status).toBe(404);
    (w.env as { TRUSTED_PROXIES?: string }).TRUSTED_PROXIES = undefined;
    expect((await from({ "x-forwarded-for": "2001:db8:1::42" })).status).toBe(404);
  });

  it("R2: GET /v1/rooms/:roomId/proofs returns head + batch proofs publicly without auth", async () => {
    const r = await call(get(`/v1/rooms/${enc(ROOM_ID)}/proofs`));
    expect(r.status).toBe(200);
    const body = (await r.json()) as { digest_version: number; head: { tree_size: number }; proofs: Record<string, unknown> };
    expect(body.digest_version).toBe(3);
    expect(body.head.tree_size).toBe(5);
    expect(body.proofs[CLAIM_ID]).toEqual({ claim_id: CLAIM_ID });
    expect((await call(get(`/v1/rooms/${enc("web:evil.example/x")}/proofs`))).status).toBe(404);
    expect((await call(post(`/v1/rooms/${enc(ROOM_ID)}/proofs`, {}))).status).toBe(405);
    w.state.noLogKey = true;
    expect((await call(get(`/v1/rooms/${enc(ROOM_ID)}/proofs`))).status).toBe(503);
  });
});

describe("log, verify, metrics", () => {
  it("log entry / proof / 404", async () => {
    expect((await call(get("/v1/log/0"))).status).toBe(200);
    expect((await call(get("/v1/log/7"))).status).toBe(404);
    expect((await call(get(`/v1/log/proof?claim=${CLAIM_ID}`))).status).toBe(200);
    expect((await call(get(`/v1/log/proof?claim=clm_01J0000000000000000000001A`))).status).toBe(404);
    expect((await call(get("/v1/log/proof?claim=nope"))).status).toBe(400);
  });

  // Org-held keys (F1): verify start carries the org's own Ed25519 public key.
  const ORG_PK = "A".repeat(43);
  it("principals/verify routes to the org's principal DO", async () => {
    const r = await call(post("/v1/principals/verify", { method: "dns_txt", domain: "acme.dev", pubkey: ORG_PK }));
    expect(r.status).toBe(200);
    expect(w.calls.principal[0]!.method).toBe("startVerification");
    expect((await call(post("/v1/principals/verify", { method: "dns_txt", domain: "Not A Domain", pubkey: ORG_PK }))).status).toBe(400);
    expect((await call(post("/v1/principals/verify", "x".repeat(2000)))).status).toBe(413);
  });

  it("principals/verify: strict org ids and per-IP / per-org token buckets", async () => {
    for (const domain of ["localhost", "foo.local", "example.com", "a.test", "x.onion", "1.2.3.4"]) {
      verifyLimiters.reset();
      expect((await call(post("/v1/principals/verify", { method: "dns_txt", domain, pubkey: ORG_PK }))).status).toBe(400);
    }
    expect(w.calls.principal).toHaveLength(0);
    verifyLimiters.reset();
    const from = (ip: string, domain: string) =>
      call(post("/v1/principals/verify", { method: "dns_txt", domain, pubkey: ORG_PK }, undefined, { "cf-connecting-ip": ip }));
    // Per org: 3 starts, then 429 with Retry-After, even from different IPs.
    for (let i = 0; i < 3; i++) expect((await from("10.0.0." + i, "acme.dev")).status).toBe(200);
    const limited = await from("10.0.0.9", "acme.dev");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // Per IP: 5 starts across distinct orgs, then 429 before any DO is addressed.
    verifyLimiters.reset();
    for (let i = 0; i < 5; i++) expect((await from("10.1.1.1", `org${i}.dev`)).status).toBe(200);
    const before = w.calls.principal.length;
    expect((await from("10.1.1.1", "org9.dev")).status).toBe(429);
    expect(w.calls.principal.length).toBe(before);
    expect(metrics.snapshot().counters.verify_rate_limited).toBe(2);
  });

  it("R1: principals/verify shares one bucket per registrable domain across sibling subdomain orgs", async () => {
    verifyLimiters.reset();
    const from = (ip: string, domain: string) =>
      call(post("/v1/principals/verify", { method: "dns_txt", domain, pubkey: ORG_PK }, undefined, { "x-forwarded-for": ip }));
    // Distinct subdomain orgs from distinct IPs: each per-org and per-IP bucket is fresh, the domain bucket is not.
    for (let i = 0; i < 20; i++) expect((await from(`10.2.${i}.1`, `s${i}.attacker.dev`)).status).toBe(200);
    expect((await from("10.3.0.1", "s99.attacker.dev")).status).toBe(429);
    expect((await from("10.3.0.2", "attacker.dev")).status).toBe(429);
    expect((await from("10.3.0.3", "other.dev")).status).toBe(200);
  });

  it("R7: verify buckets are keyed by (org, pubkey) with a separate per-org complete budget", async () => {
    verifyLimiters.reset();
    const attackerPk = "B".repeat(43);
    const victimPk = "C".repeat(43);
    const startFrom = (ip: string, pk: string) =>
      call(post("/v1/principals/verify", { method: "dns_txt", domain: "victim.dev", pubkey: pk }, undefined, { "x-forwarded-for": ip }));
    for (let i = 0; i < 3; i++) expect((await startFrom(`10.4.0.${i}`, attackerPk)).status).toBe(200);
    expect((await startFrom("10.4.0.9", attackerPk)).status).toBe(429);
    // Victim's own pubkey is NOT blocked by attacker's starts on the same org.
    expect((await startFrom("10.4.0.10", victimPk)).status).toBe(200);

    // Separate per-org complete budget (15) spans distinct pubkeys.
    verifyLimiters.reset();
    (w.env as unknown as { PRINCIPAL: { get: () => unknown } }).PRINCIPAL.get = (() => ({
      completeVerification: async () => ({ verified: false, pubkey: null }),
    })) as never;
    const compFrom = (ip: string, idx: number) =>
      call(
        post(
          "/v1/principals/verify/complete",
          { method: "dns_txt", domain: "victim.dev", pubkey: String.fromCharCode(65 + (idx % 26)).repeat(43) },
          undefined,
          { "x-forwarded-for": ip },
        ),
      );
    for (let i = 0; i < 15; i++) expect((await compFrom(`10.5.0.${i}`, i)).status).toBe(200);
    expect((await compFrom("10.5.0.99", 16)).status).toBe(429);
  });

  it("R8: per-IP auth gate limits forged bearer tokens before verifyToken / PrincipalDO", async () => {
    verifyLimiters.reset();
    const forged = "bogus.token";
    const before = w.calls.principal.length;
    let limited = 0;
    for (let i = 0; i < 125; i++) {
      const r = await call(post(`/v1/rooms/${enc(ROOM_ID)}/ws-ticket`, {}, forged, { "x-forwarded-for": "198.51.100.22" }));
      if (r.status === 429) limited++;
    }
    expect(limited).toBe(5);
    expect(w.calls.principal.length - before).toBeLessThanOrEqual(120);
    // Valid token refunds its slot and succeeds even after bursts.
    verifyLimiters.reset();
    for (let i = 0; i < 125; i++) {
      const r = await call(post(`/v1/rooms/${enc(ROOM_ID)}/ws-ticket`, {}, w.token, { "x-forwarded-for": "198.51.100.23" }));
      expect(r.status).toBe(200);
    }
  });

  it("M2/N9: /v1/metrics is operator-only (404 unset, 401 wrong token, 200 with METRICS_TOKEN; ADMIN_TOKEN does not open it)", async () => {
    await call(get("/v1/healthz"));
    expect((await call(get("/v1/metrics"))).status).toBe(404); // METRICS_TOKEN unset
    (w.env as { ADMIN_TOKEN?: string }).ADMIN_TOKEN = "a".repeat(40);
    expect((await call(get("/v1/metrics", { authorization: "Bearer " + "a".repeat(40) }))).status).toBe(404); // ADMIN_TOKEN is not enough
    const secret = "m".repeat(40);
    (w.env as { METRICS_TOKEN?: string }).METRICS_TOKEN = secret;
    expect((await call(get("/v1/metrics", { authorization: "Bearer " + "a".repeat(40) }))).status).toBe(401);
    expect((await call(get("/v1/metrics"))).status).toBe(401);
    expect((await call(get("/v1/metrics", { authorization: "Bearer " + "x".repeat(40) }))).status).toBe(401);
    const res = await call(get("/v1/metrics", { authorization: "Bearer " + secret }));
    expect(res.status).toBe(200);
    const m = (await res.json()) as { scope: string; counters: Record<string, number>; rooms?: unknown };
    expect(m.scope).toBe("isolate");
    expect(m.counters.requests).toBeGreaterThanOrEqual(1);
    expect(m.rooms).toBeUndefined();
    expect((await call(post("/v1/metrics", {}, undefined))).status).toBe(405);
  });
});

describe("adapters", () => {
  const evt = { event_id: "evt_1", type: "retirement", room: ROOM_ID } as never;
  it("emitEvent retries with an idempotency key, then throws (M6)", async () => {
    const seen: Headers[] = [];
    let n = 0;
    const f = (async (_u: string, init: RequestInit) => {
      seen.push(new Headers(init.headers));
      return new Response(null, { status: ++n < 3 ? 503 : 204 });
    }) as unknown as typeof fetch;
    await emitEvent({ EVENTS_WEBHOOK_URL: "https://hook.test/e", EVENTS_TOKEN: "s3cret" }, evt, { fetch: f, sleep: async () => {} }, 7);
    expect(n).toBe(3);
    expect(seen.every((h) => h.get("idempotency-key") === "evt_1")).toBe(true);
    expect(seen.every((h) => h.get("authorization") === "Bearer s3cret")).toBe(true);
    await emitEvent({}, evt, { fetch: (async () => { throw new Error("no"); }) as never }, 1); // no-op without URL
    await expect(
      emitEvent({ EVENTS_WEBHOOK_URL: "https://h" }, evt, { fetch: (async () => { throw new Error("x"); }) as never, sleep: async () => {} }, 1),
    ).rejects.toThrow(/delivery failed/);
  });

  it("callModel posts and parses", async () => {
    let auth = "";
    const f = (async (_u: string, init: RequestInit) => {
      auth = new Headers(init.headers).get("authorization") ?? "";
      return Response.json({ content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1, output_tokens: 2 } });
    }) as unknown as typeof fetch;
    const r = await callModel({ MODEL_API_URL: "https://m.test", MODEL_API_KEY: "k" }, { model: "m", messages: [{ role: "user", content: "x" }] }, { fetch: f });
    expect(r).toEqual({ text: "hi", usage: { input_tokens: 1, output_tokens: 2 } });
    expect(auth).toBe("Bearer k");
  });
});

void H2;
