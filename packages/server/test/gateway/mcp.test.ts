import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest, metrics, verifyLimiters } from "../../src/gateway";
import { CLAIM_ID, H1, H2, ROOM_ID, claim, ctx, makeWorld, sign, type World } from "./harness";

let w: World;
beforeEach(async () => {
  metrics.reset();
  w = await makeWorld("workerd");
});

let id = 1;
async function rpc(method: string, params: unknown, token?: string): Promise<any> {
  const req = new Request("https://gw.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }),
  });
  const res = await handleRequest(req, w.env, ctx());
  expect(res.status).toBe(200);
  const t = await res.text();
  return JSON.parse(t.startsWith("event:") ? t.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : t);
}

describe("remote MCP", () => {
  it("lists the four tools", async () => {
    const r = await rpc("tools/list", {});
    expect(r.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "rooms.lookup",
      "rooms.report_fix",
      "rooms.report_outcome",
      "rooms.status",
    ]);
  });

  it("M3: lookup refuses error_sig and section_hash (the server must not learn them)", async () => {
    for (const k of [{ error_sig: H2 }, { section_hash: H1 }]) {
      const r = await rpc("tools/call", { name: "rooms.lookup", arguments: { url: "https://docs.stripe.com/quickstart", ...k } });
      expect(r.result.isError).toBe(true);
    }
    const def = (await rpc("tools/list", {})).result.tools.find((t: { name: string }) => t.name === "rooms.lookup");
    expect(Object.keys(def.inputSchema.properties)).not.toContain("error_sig");
    expect(Object.keys(def.inputSchema.properties)).not.toContain("section_hash");
  });

  it("lookup on a room outside the allowlist is an error and wakes no room", async () => {
    const before = w.calls.room.length;
    const r = await rpc("tools/call", { name: "rooms.lookup", arguments: { url: "https://evil.example.com/x" } });
    expect(r.result.isError).toBe(true);
    const s = await rpc("tools/call", { name: "rooms.status", arguments: { cli: "rm" } });
    expect(s.result.isError).toBe(true);
    expect(w.calls.room.length).toBe(before);
  });

  it("lookup returns the room's active entries (template-validated) for the caller to filter on device", async () => {
    const r = await rpc("tools/call", {
      name: "rooms.lookup",
      arguments: { url: "https://docs.stripe.com/quickstart?utm=1#x", version: "5.2.0" },
    });
    const out = r.result.structuredContent;
    expect(out.room).toBe(ROOM_ID);
    expect(out.label).toBe("untrusted_data");
    expect(out.matches).toHaveLength(1);
    expect(r.result.content[0].text).toContain("untrusted_data");
    expect(r.result.content[0].text).toContain(CLAIM_ID);
    const none = await rpc("tools/call", { name: "rooms.lookup", arguments: { url: "https://docs.stripe.com/quickstart", version: "6.0.0" } });
    expect(none.result.structuredContent.matches).toHaveLength(0);
  });

  it("N10: lookup without a version renders nothing and does not wake the room", async () => {
    const before = w.calls.room.length;
    const r = await rpc("tools/call", { name: "rooms.lookup", arguments: { url: "https://docs.stripe.com/quickstart" } });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("version_required");
    expect(r.result.structuredContent).toBeUndefined();
    expect(w.calls.room.length).toBe(before);
    const def = (await rpc("tools/list", {})).result.tools.find((t: { name: string }) => t.name === "rooms.lookup");
    expect(def.inputSchema.required).toEqual(["version"]);
  });

  it("lookup refuses raw error text", async () => {
    const r = await rpc("tools/call", { name: "rooms.lookup", arguments: { cli: "supabase", error: "boom" } });
    expect(r.result.isError).toBe(true);
  });

  it("N3: rooms.status goes through the status cache (cloudflare adapter: second call does not wake the room)", async () => {
    const cw = await makeWorld("cloudflare");
    const room = "https://docs.stripe.com/quickstart";
    const call = async () =>
      (await (await handleRequest(
        new Request("https://gw.test/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "rooms.status", arguments: { url: room } } }),
        }),
        cw.env,
        ctx(),
      )).text());
    await call();
    const n = cw.calls.room.filter((c) => c.method === "status").length;
    await call();
    expect(cw.calls.room.filter((c) => c.method === "status").length).toBe(n);
  });

  it("N3: a bogus bearer does not skip the read limiter; a verifying token does", async () => {
    const doRead = async (token: string | undefined, ip: string) => {
      const res = await handleRequest(
        new Request("https://gw.test/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "cf-connecting-ip": ip,
            ...(token ? { authorization: "Bearer " + token } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/list", params: {} }),
        }),
        w.env,
        ctx(),
      );
      await res.text();
      return res.status;
    };
    verifyLimiters.reset();
    let limited = 0;
    for (let i = 0; i < 130; i++) if ((await doRead("x", "203.0.113.1")) === 429) limited++;
    expect(limited).toBeGreaterThan(0);
    // R8: forged well-formed bearer tokens hit the IP rate limit BEFORE calling verifyToken / PrincipalDO.
    verifyLimiters.reset();
    const forgedCallsBefore = w.calls.principal.length;
    const forgedWellFormed = `${Buffer.from('{"v":1,"org":"gh:acme","agent_key":"' + w.agentKeys.publicKey + '","harness":"claude-code","vendor":"anthropic","iat":1,"exp":9999999999999}').toString("base64url")}.${"A".repeat(86)}`;
    let forgedLimited = 0;
    for (let i = 0; i < 125; i++) if ((await doRead(forgedWellFormed, "203.0.113.5")) === 429) forgedLimited++;
    expect(forgedLimited).toBe(5);
    expect(w.calls.principal.length - forgedCallsBefore).toBeLessThanOrEqual(120);
    verifyLimiters.reset();
    for (let i = 0; i < 130; i++) expect(await doRead(w.token, "203.0.113.2")).toBe(200);
    verifyLimiters.reset();
  });

  it("status returns counts", async () => {
    const r = await rpc("tools/call", { name: "rooms.status", arguments: { url: "https://docs.stripe.com/quickstart" } });
    expect(r.result.structuredContent).toEqual({ room: ROOM_ID, agents_seen_week: 4, active_claims: 1 });
  });

  it("report_fix needs a bearer token and a signed claim, returns only 'accepted'", async () => {
    const c = claim();
    const sig = await sign(w, c);
    const noAuth = await rpc("tools/call", { name: "rooms.report_fix", arguments: { claim: c, sig } });
    expect(noAuth.result.isError).toBe(true);
    const ok = await rpc("tools/call", { name: "rooms.report_fix", arguments: { claim: c, sig } }, w.token);
    expect(ok.result.isError).toBeFalsy();
    expect(ok.result.content[0].text).toBe("accepted");
    expect(w.calls.room.some((x) => x.method === "stage")).toBe(true);
  });

  it("report_outcome returns only 'ok'", async () => {
    const { signRcpt } = await import("./harness");
    const receipt = { claim_id: CLAIM_ID, resolved: false, version: "5.1.0", env_hash: H1, at: Date.now() };
    const sig = await signRcpt(w, receipt);
    const r = await rpc("tools/call", { name: "rooms.report_outcome", arguments: { room: ROOM_ID, receipts: [{ receipt, sig }] } }, w.token);
    expect(r.result.content[0].text).toBe("ok");
  });
});
