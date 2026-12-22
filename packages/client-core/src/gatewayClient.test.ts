import {
  MAX_RECEIPTS_PER_BATCH,
  ORG_REVOKE_ALL,
  challengeCommitsToKey,
  generateKeyPair,
  orgKeyChallengeValue,
  parseOrgRevocationRequest,
  verifyOrgRevocationSignature,
  type Claim,
  type ReceiptInput,
} from "@cm/shared";
import { describe, expect, it, vi } from "vitest";
import { buildOrgRevocation, createGatewayClient, roomPath, type FetchLike, type SignedReceipt, type TimerApi } from "./gatewayClient";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function mockFetch(handler: (c: Call) => Response | Promise<Response> | "throw") {
  const calls: Call[] = [];
  const f: FetchLike = async (url, init) => {
    const c: Call = {
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(c);
    const r = await handler(c);
    if (r === "throw") throw new TypeError("network down");
    return r;
  };
  return { f, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fakeTimers() {
  let next = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const api: TimerApi = {
    setTimeout: (fn, ms) => {
      pending.set(next, { fn, ms });
      return next++;
    },
    clearTimeout: (h) => void pending.delete(h as number),
  };
  return {
    api,
    pending,
    fireAll() {
      const all = [...pending.values()];
      pending.clear();
      all.forEach((p) => p.fn());
    },
  };
}

const rcpt = (n: number): SignedReceipt => ({
  receipt: { claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV", resolved: true, version: "5.0.0", env_hash: "a".repeat(64), at: n } as ReceiptInput,
  sig: "s".repeat(86),
});
const ROOM = "web:demo.rooms.local/quickstart";
const digest = { room: ROOM, digest_version: 3, generated_at: 1, claims: [] };

describe("roomPath", () => {
  it("percent-encodes the room id as one segment", () => {
    expect(roomPath("/v1/rooms/:roomId/digest", "web:docs.x.com/a#s=abc")).toBe("/v1/rooms/web%3Adocs.x.com%2Fa%23s%3Dabc/digest");
  });
});

describe("getDigest", () => {
  it("GETs with bearer token, no version first", async () => {
    const { f, calls } = mockFetch(() => json(200, digest));
    const c = createGatewayClient({ baseUrl: "https://gw.example/", fetch: f, getToken: async () => "tok" });
    const r = await c.getDigest(ROOM);
    expect(r).toEqual({ ok: true, status: 200, value: { notModified: false, digest } });
    expect(calls[0]).toMatchObject({ url: "https://gw.example/v1/rooms/web%3Ademo.rooms.local%2Fquickstart/digest", method: "GET" });
    expect(calls[0]!.headers.authorization).toBe("Bearer tok");
  });
  it("sends If-None-Match for the held version and handles 304; ?v= only for an exact version", async () => {
    const { f, calls } = mockFetch(() => new Response(null, { status: 304 }));
    const c = createGatewayClient({ baseUrl: "https://gw.example", fetch: f });
    const r = await c.getDigest(ROOM, { held: 3 });
    expect(r).toEqual({ ok: true, status: 304, value: { notModified: true } });
    expect(calls[0]!.url).toMatch(/digest$/);
    expect(calls[0]!.headers["if-none-match"]).toBe('"3"');
    expect(calls[0]!.headers.authorization).toBeUndefined();
    await c.getDigest(ROOM, { version: 4 });
    expect(calls[1]!.url).toMatch(/digest\?v=4$/);
    expect(calls[1]!.headers["if-none-match"]).toBeUndefined();
  });
  it("status, roomMetrics and wsTicket", async () => {
    const { f, calls } = mockFetch(({ url }) =>
      url.endsWith("/status")
        ? json(200, { room: ROOM, agents_seen_week: 2, active_claims: 1 })
        : url.endsWith("/ws-ticket")
          ? json(200, { ticket: "t".repeat(43), expires_at: 5 })
          : json(200, { room: ROOM, exposure: { exposed: 0 } }),
    );
    const c = createGatewayClient({ baseUrl: "https://gw.example", fetch: f, getToken: () => "tok" });
    expect(await c.status(ROOM)).toMatchObject({ ok: true, value: { active_claims: 1 } });
    expect(await c.roomMetrics(ROOM)).toMatchObject({ ok: true });
    expect(await c.wsTicket(ROOM)).toEqual({ ok: true, status: 200, value: { ticket: "t".repeat(43), expires_at: 5 } });
    expect(calls[2]).toMatchObject({ method: "POST" });
    expect(calls[2]!.headers.authorization).toBe("Bearer tok");
  });
  it("maps errors, network failures and malformed bodies", async () => {
    let mode = 0;
    const { f } = mockFetch(() => {
      if (mode === 0) return json(404, { error: "not_allowlisted" });
      if (mode === 1) return "throw";
      if (mode === 2) return json(200, { nope: 1 });
      if (mode === 3) return new Response("<html>", { status: 502 });
      return json(401, {});
    });
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f });
    expect(await c.getDigest(ROOM)).toEqual({ ok: false, status: 404, error: "not_allowlisted" });
    mode = 1;
    expect(await c.getDigest(ROOM)).toEqual({ ok: false, status: 0, error: "unavailable" });
    mode = 2;
    expect((await c.getDigest(ROOM)).ok).toBe(false);
    mode = 3;
    expect(await c.getDigest(ROOM)).toEqual({ ok: false, status: 502, error: "unavailable" });
    mode = 4;
    expect(await c.getDigest(ROOM)).toEqual({ ok: false, status: 401, error: "unauthorized" });
  });
});

describe("stage and verify", () => {
  it("POSTs {claim, sig} and accepts 202", async () => {
    const { f, calls } = mockFetch(() => json(202, { status: "accepted" }));
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f, getToken: () => "t" });
    const claim = { claim_id: "clm_x" } as unknown as Claim;
    expect(await c.stage(ROOM, claim, "sig")).toEqual({ ok: true, status: 202, value: { status: "accepted" } });
    expect(calls[0]).toMatchObject({ method: "POST", body: { claim, sig: "sig" } });
    expect(calls[0]!.url.endsWith("/stage")).toBe(true);
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
  });
  it("surfaces validation errors with path", async () => {
    const { f } = mockFetch(() => json(400, { error: "bad_format", path: "claim.room" }));
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f });
    expect(await c.stage(ROOM, {} as Claim, "s")).toEqual({ ok: false, status: 400, error: "bad_format", path: "claim.room" });
  });
  it("verify posts {method, domain, pubkey} to /v1/principals/verify; the challenge nonce lets the client check it", async () => {
    const org = await generateKeyPair();
    const nonce = "z".repeat(32);
    const ch = {
      org_id: "dns:acme.dev",
      method: "dns_txt",
      record_name: "_cm-verify.acme.dev",
      record_value: await orgKeyChallengeValue("dns:acme.dev", org.publicKey, nonce),
      expires_at: 1,
      nonce,
    };
    const { f, calls } = mockFetch(() => json(200, ch));
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f, getToken: () => "agent-token" });
    const r = await c.verify({ method: "dns_txt", domain: "acme.dev", pubkey: org.publicKey });
    expect(r).toEqual({ ok: true, status: 200, value: ch });
    expect(calls[0]!.url).toBe("https://gw/v1/principals/verify");
    expect(calls[0]!.body).toEqual({ method: "dns_txt", domain: "acme.dev", pubkey: org.publicKey });
    expect(calls[0]!.headers.authorization).toBeUndefined(); // public route: no bearer
    expect(r.ok && (await challengeCommitsToKey(r.value, org.publicKey))).toBe(true);
    expect(r.ok && (await challengeCommitsToKey(r.value, (await generateKeyPair()).publicKey))).toBe(false);
  });

  it("verifyComplete and revoke hit their routes; buildOrgRevocation signs with the org key", async () => {
    const org = await generateKeyPair();
    const { f, calls } = mockFetch((c) =>
      c.url.endsWith("/complete") ? json(200, { verified: true, pubkey: org.publicKey }) : json(200, { revoked: true }),
    );
    const c = createGatewayClient({ baseUrl: "https://gw/", fetch: f });
    expect(await c.verifyComplete({ method: "github_org", org: "acme", pubkey: "pk" })).toEqual({
      ok: true,
      status: 200,
      value: { verified: true, pubkey: org.publicKey },
    });
    expect(calls[0]).toMatchObject({ url: "https://gw/v1/principals/verify/complete", body: { method: "github_org", org: "acme" } });

    const agent = (await generateKeyPair()).publicKey;
    const body = await buildOrgRevocation(org.privateKey, { org: "gh:acme", target: agent, now: 1_800_000_000_000 });
    expect(parseOrgRevocationRequest(JSON.parse(JSON.stringify(body))).ok).toBe(true);
    expect(body.revocation).toMatchObject({ v: 1, op: "revoke", org: "gh:acme", target: agent, ts: 1_800_000_000_000 });
    expect(await verifyOrgRevocationSignature(body.revocation, body.sig, org.publicKey)).toBe(true);
    expect(await c.revoke(body)).toEqual({ ok: true, status: 200, value: { revoked: true } });
    expect(calls[1]).toMatchObject({ url: "https://gw/v1/principals/revoke", body });
    expect(JSON.stringify(calls)).not.toContain(org.privateKey);
    const all = await buildOrgRevocation(org.privateKey, { org: "gh:acme", target: ORG_REVOKE_ALL });
    expect(all.revocation.nonce).not.toBe(body.revocation.nonce);
    await expect(buildOrgRevocation(org.privateKey, { org: "gh:acme", target: "nope" })).rejects.toThrow();
    await expect(buildOrgRevocation(org.privateKey, { org: "acme", target: agent })).rejects.toThrow();
  });

  it("revoke surfaces the gateway error", async () => {
    const { f } = mockFetch(() => json(409, { error: "forbidden", path: "revocation.nonce" }));
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f });
    const org = await generateKeyPair();
    const body = await buildOrgRevocation(org.privateKey, { org: "gh:acme", target: ORG_REVOKE_ALL });
    expect(await c.revoke(body)).toEqual({ ok: false, status: 409, error: "forbidden", path: "revocation.nonce" });
  });
});

describe("public log reads (R2)", () => {
  it("never attach Authorization: Bearer on logHead, logConsistency, logProof, or roomProofs", async () => {
    const head = { tree_size: 2, root: "a".repeat(64), at: 1000, log_key: "k".repeat(43), sig: "s".repeat(86) };
    const consistency = { from_size: 1, to_size: 2, from_root: "b".repeat(64), to_root: "a".repeat(64), path: ["c".repeat(64)] };
    const proof = { claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV", event: {}, leaf_index: 0, leaf_hash: "d".repeat(64), tree_size: 2, audit_path: [], root: "a".repeat(64) };
    const roomProofsResp = { digest_version: 3, head, proofs: { clm_01ARZ3NDEKTSV4RRFFQ69G5FAV: proof } };
    const { f, calls } = mockFetch(({ url }) => {
      if (url.endsWith("/v1/log/head")) return json(200, head);
      if (url.includes("/v1/log/consistency")) return json(200, consistency);
      if (url.includes("/v1/log/proof")) return json(200, proof);
      if (url.endsWith("/proofs")) return json(200, roomProofsResp);
      return json(404, {});
    });
    const c = createGatewayClient({ baseUrl: "https://gw.example", fetch: f, getToken: () => "secret-agent-token" });
    expect(await c.logHead()).toEqual({ ok: true, status: 200, value: head });
    expect(await c.logConsistency(1, 2)).toEqual({ ok: true, status: 200, value: consistency });
    expect(await c.logProof("clm_01ARZ3NDEKTSV4RRFFQ69G5FAV")).toEqual({ ok: true, status: 200, value: proof });
    expect(await c.roomProofs(ROOM)).toEqual({ ok: true, status: 200, value: roomProofsResp });
    expect(calls).toHaveLength(4);
    expect(calls[3]!.url).toBe("https://gw.example/v1/rooms/web%3Ademo.rooms.local%2Fquickstart/proofs");
    for (const call of calls) {
      expect(call.headers.authorization).toBeUndefined();
    }
  });
});

describe("receipt batching", () => {
  it("flushes on the timer as one batch", async () => {
    const { f, calls } = mockFetch(() => json(200, { status: "ok" }));
    const t = fakeTimers();
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f, timers: t.api, receiptFlushMs: 1234 });
    c.queueReceipt(ROOM, rcpt(1));
    c.queueReceipt(ROOM, rcpt(2));
    expect(calls).toHaveLength(0);
    expect(c.pendingReceipts()).toBe(2);
    expect([...t.pending.values()].map((p) => p.ms)).toEqual([1234]);
    t.fireAll();
    await c.flushReceipts();
    expect(calls).toHaveLength(1);
    expect((calls[0]!.body as { receipts: unknown[] }).receipts).toHaveLength(2);
    expect(calls[0]!.url.endsWith("/receipts")).toBe(true);
    expect(c.pendingReceipts()).toBe(0);
  });
  it("flushes immediately at batch size and batches per room", async () => {
    const { f, calls } = mockFetch(() => json(200, { status: "ok" }));
    const t = fakeTimers();
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f, timers: t.api, receiptBatchSize: 3 });
    c.queueReceipt(ROOM, rcpt(1));
    c.queueReceipt("pkg:npm/openai", rcpt(2));
    c.queueReceipt(ROOM, rcpt(3));
    c.queueReceipt(ROOM, rcpt(4));
    await c.flushReceipts();
    expect(calls.map((x) => (x.body as { receipts: unknown[] }).receipts.length).sort()).toEqual([1, 3]);
  });
  it("clamps batch size to the protocol maximum", async () => {
    const { f, calls } = mockFetch(() => json(200, { status: "ok" }));
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f, receiptBatchSize: 10_000, maxPendingReceipts: 10_000, timers: fakeTimers().api });
    for (let i = 0; i < MAX_RECEIPTS_PER_BATCH + 5; i++) c.queueReceipt(ROOM, rcpt(i));
    await c.flushReceipts();
    const sizes = calls.map((x) => (x.body as { receipts: unknown[] }).receipts.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_RECEIPTS_PER_BATCH);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(MAX_RECEIPTS_PER_BATCH + 5);
  });
  it("re-queues on network/5xx failure and retries later", async () => {
    let fail = true;
    const { f, calls } = mockFetch(() => (fail ? json(503, { error: "unavailable" }) : json(200, { status: "ok" })));
    const t = fakeTimers();
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f, timers: t.api });
    c.queueReceipt(ROOM, rcpt(1));
    await c.flushReceipts();
    expect(c.pendingReceipts(ROOM)).toBe(1);
    expect(t.pending.size).toBe(1); // retry scheduled
    fail = false;
    t.fireAll();
    await c.flushReceipts();
    expect(c.pendingReceipts()).toBe(0);
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });
  it("drops on 4xx and reports", async () => {
    const { f } = mockFetch(() => json(400, { error: "bad_format" }));
    const onErr = vi.fn();
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f, timers: fakeTimers().api, onReceiptFlushError: onErr });
    c.queueReceipt(ROOM, rcpt(1));
    await c.flushReceipts();
    expect(c.pendingReceipts()).toBe(0);
    expect(onErr).toHaveBeenCalledWith(ROOM, "bad_format", 1);
  });
  it("bounds memory while the gateway is down", async () => {
    const { f } = mockFetch(() => "throw");
    const onErr = vi.fn();
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: f, timers: fakeTimers().api, receiptBatchSize: 100, maxPendingReceipts: 5, onReceiptFlushError: onErr });
    for (let i = 0; i < 8; i++) c.queueReceipt(ROOM, rcpt(i));
    expect(c.pendingReceipts()).toBe(5);
    await c.flushReceipts();
    expect(c.pendingReceipts()).toBe(5);
  });
  it("close() cancels the timer", () => {
    const t = fakeTimers();
    const c = createGatewayClient({ baseUrl: "https://gw", fetch: mockFetch(() => json(200, {})).f, timers: t.api });
    c.queueReceipt(ROOM, rcpt(1));
    expect(t.pending.size).toBe(1);
    c.close();
    expect(t.pending.size).toBe(0);
  });
});
