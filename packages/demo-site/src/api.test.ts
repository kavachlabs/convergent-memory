import { beforeEach, describe, expect, it } from "vitest";
import { handle, resetIdempotencyStore } from "./api";

const call = (headers: Record<string, string>, body: unknown) =>
  handle(new Request("https://api.demo.rooms.local/v2/charge", { method: "POST", headers: { authorization: "Bearer sk_test_abcd1234", ...headers }, body: JSON.stringify(body) }));
const good = { amount: 1999, currency: "usd" };

describe("mock Acme API v5", () => {
  beforeEach(resetIdempotencyStore);

  it("v4-style request (no key, amount_cents) fails with missing_header", async () => {
    const res = await call({}, { amount_cents: 1999, currency: "usd" });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { error: { code: string; doc_url: string } };
    expect(j.error.code).toBe("missing_header");
    expect(j.error.doc_url).toContain("/changelog#v5");
  });
  it("key but old param name fails with unknown_parameter", async () => {
    const res = await call({ "x-idempotency-key": "key-12345678" }, { amount_cents: 1999, currency: "usd" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unknown_parameter");
  });
  it("fixed request succeeds and replays", async () => {
    const a = await call({ "x-idempotency-key": "key-12345678" }, good);
    expect(a.status).toBe(200);
    const b = await call({ "x-idempotency-key": "key-12345678" }, good);
    expect(b.headers.get("idempotent-replayed")).toBe("true");
    expect(await b.json()).toEqual(await a.json());
  });
  it("rejects reuse of key with different params, bad auth and wrong method", async () => {
    await call({ "x-idempotency-key": "key-12345678" }, good);
    expect((await call({ "x-idempotency-key": "key-12345678" }, { ...good, amount: 5000 })).status).toBe(400);
    const noAuth = await handle(new Request("https://x/v2/charge", { method: "POST", body: "{}" }));
    expect(noAuth.status).toBe(401);
    expect((await handle(new Request("https://x/v2/charge"))).status).toBe(405);
  });
});
