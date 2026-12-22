/** Log HTTP handlers (GET /v1/log/head, /v1/log/consistency) and the internal RoomsService HTTP transport. */
import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { logShardFor, logShardName, verifyConsistencyProof, verifyTreeHead, type ConsistencyProof, type TreeHead } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { handleLogConsistency, handleLogHead } from "../../src/log/http";
import { ROOMS_RPC_PREFIX, handleRoomsRpc } from "../../src/adapters/rooms-http";

const log = () => env.LOG.get(env.LOG.idFromName(logShardName(logShardFor(""))));
const u = (q: string) => new URL("https://gw.test/v1/log/consistency" + q);

describe("log http", () => {
  it("serves a signed head and verifiable consistency proofs", async () => {
    const before = (await (await handleLogHead(env)).json()) as TreeHead;
    expect(await verifyTreeHead(before)).toBe(true);
    for (let i = 0; i < 3; i++) {
      await log().append(
        {
          type: "retirement",
          event_id: `evt_http${i}`,
          room: "web:docs.example.com/x",
          claim_id: "clm_" + "0".repeat(25) + i,
          cluster_id: "c",
          at: i,
          digest_version: i,
          from: "active",
          to: "retired",
          reason: "superseded",
        },
        `op_httptest_${String(i).padStart(10, "0")}`,
      );
    }
    const res = await handleLogHead(env);
    expect(res.headers.get("cache-control")).toContain("max-age=15");
    const after = (await res.json()) as TreeHead;
    expect(after.tree_size).toBe(before.tree_size + 3);
    expect(after.log_key).toBe(before.log_key);
    const c = await handleLogConsistency(env, u(`?from=${before.tree_size}&to=${after.tree_size}`));
    expect(c.status).toBe(200);
    const proof = (await c.json()) as ConsistencyProof;
    expect(proof.from_root).toBe(before.root);
    expect(proof.to_root).toBe(after.root);
    expect(await verifyConsistencyProof(proof)).toBe(true);
  });

  it("validates sizes", async () => {
    expect((await handleLogConsistency(env, u("?from=1"))).status).toBe(400);
    expect((await handleLogConsistency(env, u("?from=x&to=2"))).status).toBe(400);
    expect((await handleLogConsistency(env, u("?from=3&to=2"))).status).toBe(400);
    expect((await handleLogConsistency(env, u("?from=0&to=999999"))).status).toBe(404);
  });

  it("answers 503 when the log has no signing key", async () => {
    // A fresh namespace-less env cannot be injected into the DO, so simulate the RPC error the gateway would see.
    const broken = { ...env, LOG: { idFromName: () => "x", get: () => ({ head: async () => { throw new Error("LogKeyError: LOG_SIGNING_KEY is missing or malformed"); } }) } };
    expect((await handleLogHead(broken as never)).status).toBe(503);
  });
});

describe("internal RoomsService over HTTP", () => {
  const TOKEN = "t".repeat(40);
  const call = (method: string, body: unknown, auth = `Bearer ${TOKEN}`, e: object = { ...env, ROOMS_RPC_TOKEN: TOKEN }) =>
    handleRoomsRpc(
      new Request("https://gw.test" + ROOMS_RPC_PREFIX + method, { method: "POST", headers: { authorization: auth }, body: JSON.stringify(body) }),
      e as never,
      createExecutionContext(),
      ROOMS_RPC_PREFIX + method,
    );

  it("is 404 without ROOMS_RPC_TOKEN (or a short one), 401 on a bad token", async () => {
    expect((await call("publishRoot", {}, `Bearer ${TOKEN}`, env)).status).toBe(404);
    expect((await call("publishRoot", {}, "Bearer short", { ...env, ROOMS_RPC_TOKEN: "short" })).status).toBe(404);
    expect((await call("publishRoot", {}, "Bearer nope")).status).toBe(401);
    expect((await call("publishRoot", {}, "")).status).toBe(401);
  });

  it("dispatches only allowlisted methods", async () => {
    expect((await call("constructor", {})).status).toBe(404);
    expect((await call("markSandboxPassed", { args: [] })).status).toBe(404);
    const r = await call("computeReputation", { args: [[{ rater: "dns:a.dev", ratee: "dns:b.dev", positive: 2, negative: 0 }]] });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { result: Record<string, { score: number }> };
    expect(Object.keys(body.result).sort()).toEqual(["dns:a.dev", "dns:b.dev"]);
    const p = (await (await call("publishRoot", { args: [] })).json()) as { result: { head: TreeHead } };
    expect(await verifyTreeHead(p.result.head)).toBe(true);
    expect((await call("retireBySection", { args: ["not a room", "a".repeat(64), "op_x"] })).status).toBe(500);
  });
});
