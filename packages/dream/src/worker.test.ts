import { describe, expect, it, vi } from "vitest";
import {
  CLOCK_SKEW_MS,
  ORG_ID_RE,
  candidatesCommitment,
  canonicalJson,
  generateKeyPair,
  leafHash,
  signAgentToken,
  signReceipt,
  type ForwardedReceipt,
  type LogEntry,
  type LogLeafEvent,
  type PromotionEvent,
  type ReceiptBatch,
  type ReceiptInput,
  type ReputationOverrideRecord,
  type ReputationRunRecord,
} from "@cm/shared";
import { DEFAULT_ALLOWLIST } from "@cm/client-core";
import { createDreamWorker, depsFromEnv, handleRequest, runNightly, runScheduled, DIGEST_CRON, NIGHTLY_CRON, type DreamDeps, type RoomsRpc } from "./worker";
import type { LogReader } from "./events";
import { MemoryGraphStore } from "./graph/memory";
import { nodeIds } from "./graph/types";
import { createStubSandboxRunner } from "./jobs/sandbox";
import { createHttpModelProvider } from "./provider";
import { clmId, demotion, promotion, retirement, HEX_B } from "./testutil";
import { defaultPageHashes } from "./jobs/retire";

function rooms(over: Partial<RoomsRpc> = {}): RoomsRpc & Record<string, any> {
  return {
    retireBySection: vi.fn(async () => 1),
    retireMerged: vi.fn(async () => 1),
    markSandboxPassed: vi.fn(async () => true),
    warmDigest: vi.fn(async () => {}),
    setReputation: vi.fn(async () => {}),
    ...over,
  } as never;
}
/** In-memory transparency log: what the Log DO would serve at GET /v1/log/{index}. */
function fakeLog(): LogReader & { add(e: LogLeafEvent): Promise<number>; entries: LogEntry[]; down: boolean } {
  const entries: LogEntry[] = [];
  return {
    entries,
    down: false,
    async add(e) {
      entries.push({ index: entries.length, leaf_hash: await leafHash(canonicalJson(e)), event: e, appended_at: 1 });
      return entries.length - 1;
    },
    async entry(i) {
      if (this.down) throw new Error("log down");
      return entries[i] ?? null;
    },
  };
}
const TOKEN = "events-secret";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const ACME = { ...DEFAULT_ALLOWLIST, origins: [...DEFAULT_ALLOWLIST.origins, "docs.acme.dev"] };
const mk = (o: Partial<DreamDeps> = {}): DreamDeps => ({
  store: new MemoryGraphStore(),
  rooms: rooms(),
  fetch: (async () => new Response("<h2>x</h2>")) as unknown as typeof fetch,
  now: () => 5_000_000,
  eventsToken: TOKEN,
  runToken: "run-secret",
  log: fakeLog(),
  allowlist: ACME,
  ...o,
});
const post = (path: string, body: unknown, headers: Record<string, string> = AUTH) =>
  new Request("https://dream.test" + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
/** Append to the deps' fake log, then POST {event, log_index} as the rooms worker does. */
async function emit(deps: DreamDeps, e: PromotionEvent) {
  const i = await (deps.log as ReturnType<typeof fakeLog>).add(e);
  return handleRequest(post("/events", { event: e, log_index: i }), deps);
}

describe("POST /events", () => {
  it("ingests a log-verified promotion idempotently", async () => {
    const deps = mk();
    const r1 = await emit(deps, promotion(1));
    expect(await r1.json()).toEqual({ applied: true });
    const r2 = await handleRequest(post("/events", { event: promotion(1), log_index: 0 }), deps);
    expect(await r2.json()).toEqual({ applied: false, reason: "duplicate" });
    const n = await deps.store.getNode(nodeIds.claim(clmId(1)));
    expect(n!.props.log_index).toBe(0);
    await emit(deps, demotion(2, 1));
    await emit(deps, retirement(3, 1));
    expect((await deps.store.getNode(nodeIds.claim(clmId(1))))!.t_invalid).not.toBeNull();
  });

  it("refuses events that are not in the log (C1): forged, altered, wrong index, no index", async () => {
    const deps = mk();
    const log = deps.log as ReturnType<typeof fakeLog>;
    await log.add(promotion(1));
    // A forged promotion naming attacker orgs, pointing at a real index.
    const forged = promotion(1, { principals: ["dns:attacker.dev", "gh:sybil"] });
    const r = await handleRequest(post("/events", { event: forged, log_index: 0 }), deps);
    expect(r.status).toBe(422);
    expect(await r.json()).toEqual({ error: "unverified_event", reason: "leaf_mismatch" });
    expect((await handleRequest(post("/events", { event: promotion(2), log_index: 7 }), deps)).status).toBe(422);
    expect((await handleRequest(post("/events", { event: promotion(1) }), deps)).status).toBe(400);
    expect((await handleRequest(post("/events", promotion(1)), deps)).status).toBe(400);
    // Extra fields are part of the canonical leaf: adding one breaks the match even if the parser would drop it.
    expect((await handleRequest(post("/events", { event: { ...promotion(1), extra: 1 }, log_index: 0 }), deps)).status).toBe(422);
    expect(await deps.store.getNode(nodeIds.claim(clmId(1)))).toBeNull();
    // Log unreachable: transient 503 (the emitter keeps the event and retries).
    log.down = true;
    expect((await handleRequest(post("/events", { event: promotion(1), log_index: 0 }), deps)).status).toBe(503);
    // No log reader configured: refuse everything.
    expect((await handleRequest(post("/events", { event: promotion(1), log_index: 0 }), mk({ log: undefined as never }))).status).toBe(503);
  });

  it("fails closed without EVENTS_TOKEN; constant-time bearer check; malformed input", async () => {
    const open = mk({ eventsToken: undefined as never });
    expect((await handleRequest(post("/events", promotion(1), {}), open)).status).toBe(503);
    expect((await handleRequest(post("/receipts", { receipts: [] }, {}), open)).status).toBe(503);
    const deps = mk();
    expect((await handleRequest(post("/events", promotion(1), {}), deps)).status).toBe(401);
    expect((await handleRequest(post("/events", promotion(1), { authorization: "Bearer events-secreX" }), deps)).status).toBe(401);
    expect((await handleRequest(post("/events", promotion(1), { authorization: "Bearer events-secret-longer" }), deps)).status).toBe(401);
    expect((await handleRequest(post("/events", { type: "promotion" }), deps)).status).toBe(400);
    expect((await handleRequest(post("/events", { event: { ...promotion(1), kind: "exec_step" }, log_index: 0 }), deps)).status).toBe(400);
    expect((await handleRequest(post("/events", { event: { ...promotion(1), error_sig: "zz" }, log_index: 0 }), deps)).status).toBe(400);
    expect((await handleRequest(new Request("https://d.test/events", { method: "POST", headers: AUTH, body: "{" }), deps)).status).toBe(400);
    expect((await handleRequest(new Request("https://d.test/events"), deps)).status).toBe(405);
    expect((await handleRequest(post("/nope", {}), deps)).status).toBe(404);
    expect((await (await handleRequest(new Request("https://d.test/healthz"), deps)).json())).toEqual({ ok: true });
  });

  it("default export shape: fetch and scheduled, env injected", async () => {
    const deps = mk();
    const w = createDreamWorker(() => deps);
    const i = await (deps.log as ReturnType<typeof fakeLog>).add(promotion(1));
    const res = await w.fetch(post("/events", { event: promotion(1), log_index: i }), {} as never);
    expect(res.status).toBe(200);
    const waits: Promise<unknown>[] = [];
    await w.scheduled({ cron: DIGEST_CRON }, {} as never, { waitUntil: (p) => void waits.push(p) });
    await Promise.all(waits);
    expect((deps.rooms as any).warmDigest).toHaveBeenCalledWith("web:docs.acme.dev/api/charge");
  });

  it("ignores valid reputation_run leaves cleanly on /events without touching the log or graph", async () => {
    const deps = mk();
    const runLeaf: ReputationRunRecord = {
      type: "reputation_run",
      event_id: "evt_" + "0123456789ABCDEFGHJKMNPQRS",
      edges_hash: "a".repeat(64),
      edge_count: 2,
      principal_count: 3,
      founders: ["dns:a.dev"],
      at: 4_000_000,
    };
    const r1 = await handleRequest(post("/events", { event: runLeaf, log_index: 0 }), deps);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ applied: false, reason: "ignored" });

    const r2 = await handleRequest(post("/events", runLeaf), deps);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ applied: false, reason: "ignored" });

    // Malformed reputation_run is still rejected as 400 bad_event.
    expect((await handleRequest(post("/events", { type: "reputation_run" }), deps)).status).toBe(400);
  });
});

describe("POST /receipts", () => {
  const BATCH = "rb_" + "0123456789ABCDEFGHJKMNPQRS";
  /** Org keys (as bound in each org's Principal DO), served by RoomsService.orgPublicKeys. */
  const orgKeys = new Map<string, { publicKey: string; privateKey: string }>();
  async function orgKey(org: string) {
    let k = orgKeys.get(org);
    if (!k) orgKeys.set(org, (k = await generateKeyPair()));
    return k;
  }
  const keyRooms = (over: Partial<RoomsRpc> = {}) =>
    rooms({
      orgPublicKeys: vi.fn(async (orgs: string[]) => Object.fromEntries(orgs.map((o) => [o, orgKeys.get(o)?.publicKey ?? null]))),
      ...over,
    });
  const mkr = (o: Partial<DreamDeps> = {}) => mk({ rooms: keyRooms(), ...o });
  /** A forwarded receipt: agent-signed, with an agent token signed by `tokenOrg`'s org key (default: `org`). */
  async function signed(
    org: string,
    input: Partial<ReceiptInput> = {},
    kp?: { publicKey: string; privateKey: string },
    tokenOrg = org,
  ): Promise<ForwardedReceipt> {
    const k = kp ?? (await generateKeyPair());
    const ri: ReceiptInput = { claim_id: clmId(1), resolved: true, version: "5.0.1", env_hash: "e".repeat(64), at: 4_000_000, ...input };
    const iat = 3_900_000;
    const token = ORG_ID_RE.test(tokenOrg)
      ? await signAgentToken(
          { v: 1, org: tokenOrg, agent_key: k.publicKey, harness: "claude-code", vendor: "anthropic", iat, exp: iat + 3_600_000 },
          (await orgKey(tokenOrg)).privateKey,
        )
      : undefined;
    return { input: ri, sig: await signReceipt(ri, k.privateKey), agent_key: k.publicKey, org, weight: 1, ...(token ? { token } : {}) };
  }

  it("accepts only a ReceiptBatch; re-verifies signatures; latest receipt per (org, claim_id) wins; drops invalid", async () => {
    const deps = mkr();
    await emit(deps, promotion(1));
    const kp = await generateKeyPair();
    const good = await signed("gh:x", {}, kp);
    const later = await signed("gh:x", { resolved: false, at: 4_000_001 }, kp); // same org + claim, later: wins
    const tampered = { ...(await signed("gh:y")), input: { ...good.input, resolved: false } };
    const wrongKey = { ...(await signed("gh:z")), agent_key: kp.publicKey };
    const badOrg = await signed("not an org");
    const future = await signed("gh:w", { at: 9_000_000_000 });
    const other = await signed("dns:b.dev");
    const batch: ReceiptBatch = { batch_id: BATCH, room: "web:docs.acme.dev/api/charge", receipts: [good, later, tampered, wrongKey, badOrg, future, other] };
    expect(await (await handleRequest(post("/receipts", batch), deps)).json()).toEqual({ ingested: 2, dropped: 5 });
    // A replay of the batch adds nothing.
    expect(await (await handleRequest(post("/receipts", batch), deps)).json()).toEqual({ ingested: 0, dropped: 5 });
    const edges = await deps.store.edgesFrom(nodeIds.claim(clmId(1)), { type: "receipt_by" });
    expect(edges.map((e) => e.dst).sort()).toEqual([nodeIds.principal("dns:b.dev"), nodeIds.principal("gh:x")]);
    expect(edges.find((e) => e.dst === nodeIds.principal("gh:x"))!.props.resolved).toBe(false);
  });

  it("C1 residual / N7: a receipt needs an agent token signed by ITS org for ITS agent key", async () => {
    const deps = mkr();
    await emit(deps, promotion(1));
    const kp = await generateKeyPair();
    // An EVENTS_TOKEN holder signs a receipt with its own agent key and attributes it to gh:victim:
    const noToken = { ...(await signed("gh:victim", {}, kp)), token: undefined };
    const ownOrgToken = await signed("gh:victim", {}, kp, "gh:attacker"); // token from another org
    const otherKeyToken = { ...(await signed("gh:victim")), agent_key: kp.publicKey, sig: (await signed("gh:victim", {}, kp)).sig };
    const forgedSig = await signed("gh:victim", {}, kp);
    const t = forgedSig.token!.split(".");
    const forged = { ...forgedSig, token: t[0] + "." + "A".repeat(86) };
    const unknownOrg = await signed("gh:unbound", {}, kp);
    orgKeys.delete("gh:unbound");
    const ok = await signed("gh:victim");
    const batch: ReceiptBatch = {
      batch_id: BATCH,
      room: "web:docs.acme.dev/api/charge",
      receipts: [noToken, ownOrgToken, otherKeyToken, forged, unknownOrg, ok],
    };
    expect(await (await handleRequest(post("/receipts", batch), deps)).json()).toEqual({ ingested: 1, dropped: 5 });
  });

  it("without the org key lookup (or when it fails) /receipts answers 503 so the room retries", async () => {
    const batch: ReceiptBatch = { batch_id: BATCH, room: "web:docs.acme.dev/api/charge", receipts: [await signed("gh:x")] };
    expect((await handleRequest(post("/receipts", batch), mk())).status).toBe(503);
    const down = mkr({ rooms: keyRooms({ orgPublicKeys: vi.fn(async () => Promise.reject(new Error("down"))) }) });
    expect((await handleRequest(post("/receipts", batch), down)).status).toBe(503);
  });

  it("rejects the old unsigned record shape and malformed batches", async () => {
    const deps = mkr();
    const rec = { claim_id: clmId(1), org: "gh:x", resolved: true, version: "5.0.0", env_hash: "e".repeat(64), at: 1 };
    expect((await handleRequest(post("/receipts", { receipts: [rec] }), deps)).status).toBe(400);
    expect((await handleRequest(post("/receipts", { batch_id: "rb_x", room: "web:docs.acme.dev/a", receipts: [] }), deps)).status).toBe(400);
    expect((await handleRequest(post("/receipts", { batch_id: BATCH, room: "nope", receipts: [] }), deps)).status).toBe(400);
    const unsigned = { batch_id: BATCH, room: "web:docs.acme.dev/a", receipts: [{ input: { ...rec, org: undefined }, org: "gh:x", sig: "", agent_key: "", weight: 1 }] };
    expect(await (await handleRequest(post("/receipts", unsigned), deps)).json()).toEqual({ ingested: 0, dropped: 1 });
  });

  it("receipts feed the reputation edges of the nightly pass", async () => {
    const deps = mkr({ rooms: keyRooms({ computeReputation: vi.fn(async () => ({})) }) });
    await emit(deps, promotion(1)); // converged by dns:a.dev, dns:b.dev, gh:c
    const batch: ReceiptBatch = { batch_id: BATCH, room: "web:docs.acme.dev/api/charge", receipts: [await signed("gh:rater")] };
    await handleRequest(post("/receipts", batch), deps);
    await runNightly(deps, { day: "2026-12-14" });
    const edges = (deps.rooms.computeReputation as any).mock.calls[0][0];
    expect(edges).toContainEqual({ rater: "gh:rater", ratee: "dns:a.dev", positive: 1, negative: 0 });
  });

  it("R10: enforces input.at within [iat - CLOCK_SKEW_MS, exp + CLOCK_SKEW_MS], checks tokens_not_before / rotated_at, and drops raw tokens", async () => {
    const kp = await generateKeyPair();
    const iat = 3_900_000;
    const exp = 4_200_000;
    const makeSigned = async (at: number, tokenIat = iat, tokenExp = exp) => {
      const ri: ReceiptInput = { claim_id: clmId(1), resolved: true, version: "5.0.1", env_hash: "e".repeat(64), at };
      const token = await signAgentToken(
        { v: 1, org: "gh:r10", agent_key: kp.publicKey, harness: "claude-code", vendor: "anthropic", iat: tokenIat, exp: tokenExp },
        (await orgKey("gh:r10")).privateKey,
      );
      return { input: ri, sig: await signReceipt(ri, kp.privateKey), agent_key: kp.publicKey, org: "gh:r10", weight: 1, token };
    };

    const tooEarly = await makeSigned(iat - CLOCK_SKEW_MS - 1);
    const tooLate = await makeSigned(exp + CLOCK_SKEW_MS + 1);
    const atMinEdge = await makeSigned(iat - CLOCK_SKEW_MS);
    const atMaxEdge = await makeSigned(exp + CLOCK_SKEW_MS);

    const deps = mk({
      now: () => exp + CLOCK_SKEW_MS + 1000,
      rooms: keyRooms(),
    });
    await emit(deps, promotion(1));

    const badBatch: ReceiptBatch = { batch_id: BATCH, room: "web:docs.acme.dev/api/charge", receipts: [tooEarly, tooLate] };
    expect(await (await handleRequest(post("/receipts", badBatch), deps)).json()).toEqual({ ingested: 0, dropped: 2 });

    const edgeBatch: ReceiptBatch = { batch_id: BATCH, room: "web:docs.acme.dev/api/charge", receipts: [atMinEdge, atMaxEdge] };
    expect(await (await handleRequest(post("/receipts", edgeBatch), deps)).json()).toEqual({ ingested: 1, dropped: 1 });

    // tokens_not_before and rotated_at reject older tokens even when input.at is inside [iat, exp].
    const cutDeps = (extra: { tokens_not_before?: number; rotated_at?: number }) =>
      mk({
        now: () => exp,
        rooms: rooms({
          orgPublicKeys: vi.fn(async () => ({
            "gh:r10": { pubkey: (await orgKey("gh:r10")).publicKey, ...extra },
          })),
        }),
      });
    const fresh = await makeSigned(iat + 1000);
    const b: ReceiptBatch = { batch_id: BATCH, room: "web:docs.acme.dev/api/charge", receipts: [fresh] };
    expect(await (await handleRequest(post("/receipts", b), cutDeps({ tokens_not_before: iat + 1 }))).json()).toEqual({
      ingested: 0,
      dropped: 1,
    });
    expect(await (await handleRequest(post("/receipts", b), cutDeps({ rotated_at: iat + 1 }))).json()).toEqual({
      ingested: 0,
      dropped: 1,
    });
    const accepted = cutDeps({ tokens_not_before: iat, rotated_at: iat });
    await emit(accepted, promotion(1));
    expect(await (await handleRequest(post("/receipts", b), accepted)).json()).toEqual({ ingested: 1, dropped: 0 });
    const storedEdges = await accepted.store.edgesFrom(nodeIds.claim(clmId(1)), { type: "receipt_by" });
    expect(JSON.stringify(storedEdges)).not.toContain(fresh.token);
  });
});

describe("POST /candidates (N1)", () => {
  const CB = "cb_" + "0123456789ABCDEFGHJKMNPQRS";
  const SALT = "s".repeat(43);
  const cands = [{ org: "gh:cand", staged_claim_id: clmId(9), claim_hash: "d".repeat(64) }];
  const batch = { batch_id: CB, room: "web:docs.acme.dev/api/charge", claim_id: clmId(1), salt: SALT, candidates: cands };

  it("needs EVENTS_TOKEN; 409 until the promotion is ingested; then adds co_converged edges matching the commitment", async () => {
    const deps = mk();
    expect((await handleRequest(post("/candidates", batch, {}), deps)).status).toBe(401);
    expect((await handleRequest(post("/candidates", batch), deps)).status).toBe(409);
    await emit(deps, promotion(1, { candidates_commitment: await candidatesCommitment(SALT, cands) }));
    expect(await (await handleRequest(post("/candidates", batch), deps)).json()).toEqual({ applied: true, edges: 1 });
    expect(await (await handleRequest(post("/candidates", batch), deps)).json()).toEqual({ applied: false, reason: "duplicate" });
    const e = await deps.store.edgesFrom(nodeIds.claim(clmId(1)), { type: "co_converged" });
    expect(e.map((x) => x.dst)).toEqual([nodeIds.principal("gh:cand")]);
  });

  it("refuses a list that does not match the logged commitment, and malformed batches", async () => {
    const deps = mk();
    await emit(deps, promotion(1, { candidates_commitment: await candidatesCommitment(SALT, cands) }));
    const extra = { ...batch, candidates: [...cands, { org: "gh:sneaky", staged_claim_id: clmId(8), claim_hash: "e".repeat(64) }] };
    expect((await handleRequest(post("/candidates", extra), deps)).status).toBe(422);
    expect((await handleRequest(post("/candidates", { ...batch, salt: "t".repeat(43) }), deps)).status).toBe(422);
    expect((await handleRequest(post("/candidates", { ...batch, candidates: [] }), deps)).status).toBe(400);
    expect((await handleRequest(post("/candidates", { ...batch, note: "x" }), deps)).status).toBe(400);
    expect((await handleRequest(post("/candidates", { ...batch, batch_id: "rb_" + CB.slice(3) }), deps)).status).toBe(400);
    expect(await deps.store.edgesFrom(nodeIds.claim(clmId(1)), { type: "co_converged" })).toEqual([]);
  });
});

describe("POST /run", () => {
  it("is refused without RUN_TOKEN or with a bad one; runs the requested job", async () => {
    const deps = mk();
    const run = (q: string, auth: Record<string, string>, d = deps) => handleRequest(post("/run" + q, {}, auth), d);
    expect((await run("", {}, mk({ runToken: undefined as never }))).status).toBe(503);
    expect((await run("", AUTH)).status).toBe(401); // the events token does not open /run
    const ok = { authorization: "Bearer run-secret" };
    const digest = await run("?job=digest", ok);
    expect(await digest.json()).toMatchObject({ job: "digest", result: { warmed: [] } });
    const nightly = await run("", ok);
    expect(((await nightly.json()) as { job: string }).job).toBe("nightly");
    expect((await run("?job=other", ok)).status).toBe(400);
  });

  it("accepts an operator ?day= run key and rejects anything but a date or UTC date-time", async () => {
    const deps = mk();
    const ok = { authorization: "Bearer run-secret" };
    const run = (q: string) => handleRequest(post("/run" + q, {}, ok), deps);
    expect((await run("?job=nightly&day=2026-12-15")).status).toBe(200);
    expect((await run("?job=nightly&day=2026-12-15T06:01:02")).status).toBe(200);
    for (const bad of ["today", "2026-12-15%00", "2026-12-15T06:01", "../x", ""]) expect((await run(`?job=nightly&day=${bad}`)).status).toBe(400);
  });
});

describe("env wiring", () => {
  it("self-hosted: HTTP RoomsRpc and log reader from ROOMS_URL; refuses to start with neither transport", async () => {
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${u} ${new Headers(init?.headers).get("authorization") ?? ""}`);
      if (String(u).includes("/v1/log/")) return new Response(JSON.stringify({ index: 0, leaf_hash: "x", event: {}, appended_at: 0 }));
      return new Response(JSON.stringify({ result: 3 }));
    }) as typeof fetch;
    try {
      const d = depsFromEnv({ ROOMS_URL: "http://lb:8080/", ROOMS_RPC_TOKEN: "rpc", PG_HTTP_URL: "http://pg", EVENTS_TOKEN: "e", RUN_TOKEN: "r" });
      expect(await d.rooms.retireBySection("web:a.dev/x", "h", "op")).toBe(3);
      await d.log!.entry(0);
      expect(calls).toEqual(["POST http://lb:8080/v1/internal/rooms/retireBySection Bearer rpc", "GET http://lb:8080/v1/log/0 "]);
      expect(d.eventsToken).toBe("e");
      expect(d.runToken).toBe("r");
    } finally {
      globalThis.fetch = real;
    }
    expect(() => depsFromEnv({ PG_HTTP_URL: "http://pg" })).toThrow(/ROOMS/);
    const cf = depsFromEnv({ ROOMS: rooms(), ROOMS_HTTP: { fetch: async () => new Response(null, { status: 404 }) }, PG_HTTP_URL: "http://pg" });
    expect(await cf.log!.entry(5)).toBeNull();
    expect(cf.eventsToken).toBeUndefined();
  });
});

describe("scheduled passes", () => {
  it("digest cron only warms; nightly cron runs retire, generalise, probe, reputation", async () => {
    const store = new MemoryGraphStore();
    // three rooms promote the same fix under /api
    const log = fakeLog();
    for (const [i, p] of [[1, "a"], [2, "b"], [3, "c"]] as const) {
      await emit(mk({ store, log }), promotion(i, { room: `web:docs.acme.dev/api/${p}` } as never));
    }
    const sandbox = createStubSandboxRunner(true);
    const r = rooms({
      computeReputation: vi.fn(async () => ({})),
      failureStats: vi.fn(async () => []),
      publishRoot: vi.fn(async () => ({ head: { tree_size: 3, root: "r".repeat(64), at: 1 }, payload: "{}" })),
    });
    expect(await defaultPageHashes("<h2>x</h2>")).not.toContain(HEX_B);
    const deps = mk({ store, rooms: r, sandbox });

    const light = await runScheduled(DIGEST_CRON, deps);
    expect((light as { warmed: string[] }).warmed).toHaveLength(3);
    expect(r.retireBySection).not.toHaveBeenCalled();

    const out = await runNightly(deps, { day: "2026-12-14" }) as any;
    expect(out.retired.filter((x: any) => x.status === "changed")).toHaveLength(3);
    expect(r.retireBySection).toHaveBeenCalledTimes(3);
    expect(out.proposed).toBe(1);
    expect(out.probes).toHaveLength(1);
    expect(out.probes[0].outcome.status).toBe("passed");
    // Dreamed claims are served from the graph only; rooms are never asked to mark them.
    expect(r.markSandboxPassed).not.toHaveBeenCalled();
    expect(r.failureStats).toHaveBeenCalledWith(expect.arrayContaining(["web:docs.acme.dev/api/a"]));
    expect(r.publishRoot).toHaveBeenCalledTimes(1);
    expect(out.root).toEqual({ tree_size: 3, root: "r".repeat(64) });
    expect(out.draftedPrPreviews).toBe(3);
    // computeReputation ran even with zero edges (founders bootstrap, H5).
    expect(r.computeReputation).toHaveBeenCalledWith([], expect.any(Array));
    expect(out.reputation).toEqual({ edges: 0, updated: [], failed: [] });
    // the dreamed claim became servable only through the probe
    const served = (await store.servedClaims()).filter((n) => n.origin === "dreamed");
    expect(served).toHaveLength(1);

    // the nightly pass is rerunnable: proposal not duplicated, probe not repeated for verified claims
    const again = await runScheduled(NIGHTLY_CRON, deps) as any;
    expect(again.proposed).toBe(0);
    expect(again.probes).toHaveLength(0);
  });

  it("without a sandbox runner, dreamed claims stay unserved", async () => {
    const store = new MemoryGraphStore();
    const log = fakeLog();
    for (const [i, p] of [[1, "a"], [2, "b"], [3, "c"]] as const) {
      await emit(mk({ store, log }), promotion(i, { room: `web:docs.acme.dev/api/${p}` } as never));
    }
    await runNightly(mk({ store }));
    expect((await store.servedClaims()).every((n) => n.origin === "converged")).toBe(true);
  });

  it("N5: runNightly discovers override-only orgs from the transparency log and zeroes them", async () => {
    const store = new MemoryGraphStore();
    const log = fakeLog();
    const ov: ReputationOverrideRecord = {
      type: "reputation_override",
      event_id: "evt_" + "0123456789ABCDEFGHJKMNPQRS",
      org: "gh:manual-only",
      source: "rpc",
      score: 0.75,
      cluster: "c:manual",
      prev_score: null,
      prev_cluster: null,
      at: 1000,
    };
    await log.add(ov);
    const r = rooms({
      computeReputation: vi.fn(async (_edges: unknown, principals: string[]) =>
        Object.fromEntries(principals.map((p) => [p, { score: 0, cluster: `c:${p}`, attest: "1.abc" }])),
      ),
    });
    const out = await runNightly(mk({ store, log, rooms: r }), { day: "2026-12-18" });
    expect(r.computeReputation).toHaveBeenCalledWith([], ["gh:manual-only"]);
    expect(r.setReputation).toHaveBeenCalledWith("gh:manual-only", 0, "c:gh:manual-only", expect.stringMatching(/^op_/), "1.abc");
    expect(out.reputation?.updated).toEqual(["gh:manual-only"]);
  });
});

describe("model provider", () => {
  it("posts to an external API and returns text", async () => {
    const f = (async (_u: string, init: RequestInit) => new Response(JSON.stringify({ text: "ok:" + JSON.parse(String(init.body)).prompt }))) as unknown as typeof fetch;
    const m = createHttpModelProvider({ url: "https://m.test", apiKey: "k", fetch: f });
    expect(await m.complete({ system: "s", prompt: "p" })).toBe("ok:p");
    const bad = createHttpModelProvider({ url: "https://m.test", fetch: (async () => new Response("{}")) as unknown as typeof fetch });
    await expect(bad.complete({ system: "s", prompt: "p" })).rejects.toThrow();
  });
});

describe("GET & POST /draft-prs", () => {
  const RUN_AUTH = { authorization: "Bearer run-secret" };

  it("fails closed without RUN_TOKEN, rejects EVENTS_TOKEN or bad methods, and makes zero external fetch calls", async () => {
    const fetchNever = vi.fn(async () => {
      throw new Error("external fetch must never be called by /draft-prs");
    }) as unknown as typeof fetch;

    const unconfigured = mk({ runToken: undefined as never, fetch: fetchNever });
    expect((await handleRequest(new Request("https://dream.test/draft-prs"), unconfigured)).status).toBe(503);
    expect((await handleRequest(post("/draft-prs", {}, {}), unconfigured)).status).toBe(503);

    const deps = mk({ fetch: fetchNever });
    expect((await handleRequest(new Request("https://dream.test/draft-prs"), deps)).status).toBe(401);
    expect((await handleRequest(new Request("https://dream.test/draft-prs", { headers: AUTH }), deps)).status).toBe(401);
    expect((await handleRequest(post("/draft-prs", {}, AUTH), deps)).status).toBe(401);
    expect(
      (await handleRequest(new Request("https://dream.test/draft-prs", { method: "DELETE", headers: RUN_AUTH }), deps)).status,
    ).toBe(405);

    // Bad inputs
    expect(
      (await handleRequest(new Request("https://dream.test/draft-prs?repo=evil/../x", { headers: RUN_AUTH }), deps)).status,
    ).toBe(400);
    expect(
      (await handleRequest(new Request("https://dream.test/draft-prs?limit=0", { headers: RUN_AUTH }), deps)).status,
    ).toBe(400);
    expect(
      (await handleRequest(new Request("https://dream.test/draft-prs?limit=999", { headers: RUN_AUTH }), deps)).status,
    ).toBe(400);
    expect((await handleRequest(post("/draft-prs", { repo: "bad repo" }, RUN_AUTH), deps)).status).toBe(400);
    expect((await handleRequest(post("/draft-prs", { limit: -1 }, RUN_AUTH), deps)).status).toBe(400);
    expect((await handleRequest(post("/draft-prs", { extra: true }, RUN_AUTH), deps)).status).toBe(400);
    expect(fetchNever).not.toHaveBeenCalled();
  });

  it("renders deterministic SAFE_VALUE_RE-sanitized previews for active converged claims only", async () => {
    const fetchNever = vi.fn(async () => {
      throw new Error("external fetch must never be called by /draft-prs");
    }) as unknown as typeof fetch;
    const deps = mk({ fetch: fetchNever });

    // Claim 1: web room (active)
    await emit(deps, promotion(1, { room: "web:docs.acme.dev/api/charge", at: 1_000 }));
    // Claim 2: pkg room (active, newer promoted_at -> sorted first)
    await emit(
      deps,
      promotion(2, {
        room: "pkg:npm/@anthropic-ai/sdk",
        at: 2_000,
        version_range: ">=1.0.0 <2.0.0",
        kind: "remove_param",
        fix: { symbol: "client.messages.create", param: "temperature" },
      } as never),
    );
    // Claim 3: cli room, then demoted to contested -> must be excluded!
    await emit(
      deps,
      promotion(3, {
        room: "cli:supabase",
        at: 3_000,
        kind: "remove_param",
        fix: { symbol: "--legacy", param: "--legacy" },
      } as never),
    );
    await emit(deps, demotion(4, 3, { room: "cli:supabase", at: 3_500 }));
    // Claim 5: retired -> must be excluded!
    await emit(deps, promotion(5, { room: "web:docs.acme.dev/api/old", at: 4_000 }));
    await emit(deps, retirement(6, 5, { room: "web:docs.acme.dev/api/old", at: 4_500 }));

    // GET /draft-prs
    const getRes = await handleRequest(new Request("https://dream.test/draft-prs", { headers: RUN_AUTH }), deps);
    expect(getRes.status).toBe(200);
    const body1 = (await getRes.json()) as { count: number; previews: any[] };
    expect(body1.count).toBe(2);
    expect(body1.previews.map((p) => p.claim_id)).toEqual([clmId(2), clmId(1)]);

    const pPkg = body1.previews[0]!;
    expect(pPkg).toMatchObject({
      claim_id: clmId(2),
      room: "pkg:npm/@anthropic-ai/sdk",
      version_range: ">=1.0.0 <2.0.0",
      principals: 3,
      vendors: 2,
      repo: "anthropic-ai/sdk",
      title: "docs: note on remove param (3 organisations converged)",
    });
    expect(pPkg.body).toContain("For `client.messages.create`, the parameter `temperature` was removed.");
    expect(pPkg.body).toContain("| Independent organisations | 3 |");

    // Deterministic across repeat GET and POST with repo + limit override
    const getRes2 = await handleRequest(new Request("https://dream.test/draft-prs", { headers: RUN_AUTH }), deps);
    expect(await getRes2.json()).toEqual(body1);

    const postRes = await handleRequest(
      post("/draft-prs", { repo: "upstash/context7", limit: 1 }, RUN_AUTH),
      deps,
    );
    expect(postRes.status).toBe(200);
    const bodyPost = (await postRes.json()) as { count: number; previews: any[] };
    expect(bodyPost.count).toBe(1);
    expect(bodyPost.previews[0]!.repo).toBe("upstash/context7");
    expect(bodyPost.previews[0]!.claim_id).toBe(clmId(2));

    // Tamper a stored node's fix with a backtick/newline payload -> SAFE_VALUE_RE / parseFix drops it cleanly
    await deps.store.patchNodeProps(nodeIds.claim(clmId(2)), {
      fix: { symbol: "client.messages.create`; rm -rf /", param: "temperature\n# injected" },
    });
    const afterTamper = (await (
      await handleRequest(new Request("https://dream.test/draft-prs", { headers: RUN_AUTH }), deps)
    ).json()) as { count: number; previews: any[] };
    expect(afterTamper.count).toBe(1);
    expect(afterTamper.previews[0]!.claim_id).toBe(clmId(1));
    expect(JSON.stringify(afterTamper)).not.toContain("rm -rf");
    expect(fetchNever).not.toHaveBeenCalled();
  });
});
