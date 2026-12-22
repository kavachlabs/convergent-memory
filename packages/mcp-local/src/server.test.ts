import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FIX_KINDS,
  UNTRUSTED_LABEL,
  auditPathFromLeaves,
  canonicalJson,
  generateKeyPair,
  leafHash,
  rootFromLeaves,
  signTreeHead,
  type Digest,
  type DigestEntry,
  type InclusionProof,
  type PromotionRecord,
  type RoomTarget,
} from "@cm/shared";
import { loadOrCreateKey } from "./config";
import type { Core } from "./core";
import { createGateway } from "./gateway";
import { createLogVerifier } from "./logVerifier";
import { ReceiptBatcher } from "./receipts";
import { createHandlers, TOOL_DEFS } from "./server";

const h64 = (c: string) => c.repeat(64);
const RAW_ERROR = "HTTP 400 missing_header idempotency-key at /Users/alice/app.ts:12 token=sk_live_SECRET123";
const CLAIM_A = "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CLAIM_B = "clm_01ARZ3NDEKTSV4RRFFQ69G5FAW";

function entry(id: string, sig: string): DigestEntry {
  return {
    claim_id: id, cluster_id: "c", error_sig: sig, section_hash: h64("a"), version_range: ">=5.0.0 <6",
    kind: "add_header", fix: { symbol: "POST /v2/charge", header: "x-idempotency-key", value_kind: "uuid" },
    risk_tier: 1, state: "active", principals: 2, vendors: 2, evidence: { before_status: 400, after_status: 200 },
    promoted_at: 1, log_index: 1,
  } as DigestEntry;
}
const SIG = h64("1");
const digest: Digest = { room: "web:docs.acme.dev/quickstart", digest_version: 7, generated_at: 1, claims: [entry(CLAIM_A, SIG), entry(CLAIM_B, h64("2"))] };

function mockCore(): Core {
  return {
    normaliseError: vi.fn(async (raw: string) => ({ error_norm: raw.toLowerCase().includes("missing_header") ? "http 400 missing_header" : "other", error_sig: SIG })),
    roomIdFromUrl: vi.fn(async (u: string) => (u.includes("docs.acme.dev") ? "web:docs.acme.dev/quickstart" : null)),
    roomForTarget: vi.fn(async (t: RoomTarget) => ("cli" in t && t.cli === "supabase" ? "cli:supabase" : null)),
    redact: vi.fn(async (t: string) => t.replace(/\/Users\/\S+/g, "<path>").replace(/token=\S+/g, "token=<redacted>")),
    hasSecret: vi.fn(async (t: string) => /sk_live/.test(t)),
    filterDigest: vi.fn(async (d: Digest, q: { error_sig: string }) => d.claims.filter((c) => c.error_sig === q.error_sig)),
    renderClaims: vi.fn(async (e: DigestEntry[]) => `[${UNTRUSTED_LABEL}] ${e.map((x) => x.claim_id).join(",")}`),
    generateKeyPair: vi.fn(async () => ({ publicKey: "P".repeat(43), privateKey: "K".repeat(43) })),
    signClaim: vi.fn(async () => "s".repeat(86)),
    signReceipt: vi.fn(async () => "r".repeat(86)),
  };
}

function setup() {
  const core = mockCore();
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchSpy = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.endsWith("/digest")) return new Response(JSON.stringify(digest), { status: 200 });
    return new Response(JSON.stringify({ status: "accepted" }), { status: 202 });
  });
  const gateway = createGateway("https://gw.test", "tok", fetchSpy as unknown as typeof fetch);
  const receipts = new ReceiptBatcher(gateway, core, "K".repeat(43), { flushMs: 10_000 });
  const handlers = createHandlers({ core, gateway, receipts, privateKey: "K".repeat(43) });
  return { core, calls, fetchSpy, receipts, handlers };
}

const LOOKUP = { url: "https://docs.acme.dev/quickstart?session=abc", version: "5.1.0", error: RAW_ERROR };
const FIX = {
  url: "https://docs.acme.dev/quickstart", section_hash: h64("a"), version_range: ">=5.0.0 <6", error: RAW_ERROR,
  evidence: { before_status: 400, after_status: 200 }, kind: "add_header",
  fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
};

describe("input validation", () => {
  it("rejects malformed input for every tool without touching the network", async () => {
    const { handlers, fetchSpy } = setup();
    for (const [tool, args] of [
      ["rooms.lookup", {}], ["rooms.lookup", { url: "https://x.dev", package: "npm/x" }],
      ["rooms.report_fix", { ...FIX, kind: "exec_step" }], ["rooms.report_fix", { url: FIX.url }],
      ["rooms.report_outcome", { claim_id: "nope", resolved: true }], ["rooms.status", { url: "ftp://x" }],
    ] as const) {
      const r = await handlers.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.content[0]!.text).toMatch(/^invalid_input/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("unknown tool is an error", async () => {
    expect((await setup().handlers.call("rooms.nope", {})).isError).toBe(true);
  });
});

describe("lookup", () => {
  it("fetches the whole digest, filters locally, renders untrusted", async () => {
    const { handlers, calls, core } = setup();
    const r = await handlers.call("rooms.lookup", LOOKUP);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://gw.test/v1/rooms/${encodeURIComponent("web:docs.acme.dev/quickstart")}/digest`);
    expect(core.filterDigest).toHaveBeenCalledOnce();
    const out = r.structuredContent as { matches: DigestEntry[]; label: string };
    expect(out.matches.map((m) => m.claim_id)).toEqual([CLAIM_A]); // CLAIM_B filtered out locally
    expect(out.label).toBe(UNTRUSTED_LABEL);
    expect(r.content[0]!.text).toContain(UNTRUSTED_LABEL);
  });
  it("requires an error or error_sig", async () => {
    const r = await setup().handlers.call("rooms.lookup", { url: LOOKUP.url });
    expect(r.isError).toBe(true);
  });
  it("not-allowlisted url yields an error, no fetch", async () => {
    const { handlers, fetchSpy } = setup();
    const r = await handlers.call("rooms.lookup", { url: "https://evil.example/x", error: "boom" });
    expect(r.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("privacy: raw error never leaves", () => {
  it("no request (url, headers, body) contains any part of the raw error", async () => {
    const { handlers, calls } = setup();
    await handlers.call("rooms.lookup", LOOKUP);
    const r = await handlers.call("rooms.report_fix", FIX);
    expect(r.content[0]!.text).toBe("accepted");
    expect(calls.some((c) => c.url.endsWith("/stage"))).toBe(true);
    for (const c of calls) {
      const wire = JSON.stringify([c.url, c.init]);
      for (const frag of ["alice", "sk_live", "SECRET123", "app.ts", "/Users", RAW_ERROR]) expect(wire).not.toContain(frag);
    }
    const staged = JSON.parse(String(calls.find((c) => c.url.endsWith("/stage"))!.init!.body));
    expect(staged.claim.error_sig).toBe(SIG);
    expect(staged.claim.error).toBeUndefined();
  });
  it("lookup sends only GET without body", async () => {
    const { handlers, calls } = setup();
    await handlers.call("rooms.lookup", LOOKUP);
    expect(calls.every((c) => !c.init?.body)).toBe(true);
  });
  it("report_fix refuses when a secret survives redaction and stages nothing", async () => {
    const { handlers, calls, core } = setup();
    (core.normaliseError as ReturnType<typeof vi.fn>).mockImplementation(async (t: string) => ({ error_norm: t, error_sig: SIG }));
    (core.redact as ReturnType<typeof vi.fn>).mockImplementation(async (t: string) => t);
    const r = await handlers.call("rooms.report_fix", FIX);
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("auto-receipts", () => {
  it("report_outcome for a served claim is batched into one signed receipts POST", async () => {
    const { handlers, calls, receipts, core } = setup();
    await handlers.call("rooms.lookup", LOOKUP);
    expect((await handlers.call("rooms.report_outcome", { claim_id: CLAIM_A, resolved: true })).content[0]!.text).toBe("ok");
    await handlers.call("rooms.report_outcome", { claim_id: CLAIM_B, resolved: false, version: "5.2.0" }); // never served -> ignored
    expect(calls.filter((c) => c.url.endsWith("/receipts"))).toHaveLength(0); // still queued
    expect(receipts.pending).toBe(1);
    await receipts.flush();
    const posts = calls.filter((c) => c.url.endsWith("/receipts"));
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0]!.init!.body));
    expect(body.receipts).toHaveLength(1);
    expect(body.receipts[0].receipt).toMatchObject({ claim_id: CLAIM_A, resolved: true, version: "5.1.0" });
    expect(body.receipts[0].sig).toHaveLength(86);
    expect(core.signReceipt).toHaveBeenCalledOnce();
  });
  it("successful report_fix confirms served claims for the same error; duplicates sent once", async () => {
    const { handlers, calls, receipts } = setup();
    await handlers.call("rooms.lookup", LOOKUP);
    await handlers.call("rooms.report_fix", FIX);
    await handlers.call("rooms.report_outcome", { claim_id: CLAIM_A, resolved: true });
    await receipts.flush();
    const posts = calls.filter((c) => c.url.endsWith("/receipts"));
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]!.init!.body)).receipts.map((r: { receipt: { claim_id: string } }) => r.receipt.claim_id)).toEqual([CLAIM_A]);
  });
  it("a successful but DIFFERENT fix confirms nothing (M7: clusterKey must match)", async () => {
    const { handlers, receipts } = setup();
    await handlers.call("rooms.lookup", LOOKUP);
    const r1 = await handlers.call("rooms.report_fix", { ...FIX, fix: { ...FIX.fix, header: "X-Request-Id" } });
    expect(r1.content[0]!.text).toBe("accepted");
    expect(receipts.pending).toBe(0);
    const r2 = await handlers.call("rooms.report_fix", {
      ...FIX,
      kind: "rename_param",
      fix: { symbol: "POST /v2/charge", from: "idempotency", to: "idempotency_key" },
    });
    expect(r2.content[0]!.text).toBe("accepted");
    expect(receipts.pending).toBe(0);
  });
  it("no exact version known: no receipt, never one invented from the reported range", async () => {
    const { handlers, receipts } = setup();
    await handlers.call("rooms.lookup", { ...LOOKUP, version: "5.1" }); // partial: not exact
    await handlers.call("rooms.report_fix", FIX);
    expect(receipts.pending).toBe(0);
    await handlers.call("rooms.report_outcome", { claim_id: CLAIM_A, resolved: true });
    expect(receipts.pending).toBe(0);
    // An explicit exact version on report_outcome is used.
    await handlers.call("rooms.report_outcome", { claim_id: CLAIM_A, resolved: true, version: "5.1.3" });
    expect(receipts.pending).toBe(1);
  });
  it("failed fix (after_status>=400) sends no receipt", async () => {
    const { handlers, receipts } = setup();
    await handlers.call("rooms.lookup", LOOKUP);
    await handlers.call("rooms.report_fix", { ...FIX, evidence: { before_status: 400, after_status: 500 } });
    expect(receipts.pending).toBe(0);
  });
  it("flushes automatically when the batch is full", async () => {
    const { core } = setup();
    const sent: number[] = [];
    const gw = { receipts: async (_r: string, b: unknown[]) => void sent.push(b.length) } as never;
    const b = new ReceiptBatcher(gw, core, "K", { maxBatch: 3, flushMs: 60_000 });
    for (let i = 0; i < 3; i++)
      await b.add("web:x.dev/a", { claim_id: `clm_${String(i).padStart(26, "0")}`, resolved: true, version: "1.0.0", env_hash: h64("e"), at: 1 });
    await vi.waitFor(() => expect(sent).toEqual([3]));
  });
});

describe("key storage", () => {
  let dir: string;
  afterEach(() => undefined);
  it("generates the key once with 0600 perms in a 0700 dir", async () => {
    dir = await mkdtemp(join(tmpdir(), "rooms-"));
    const core = mockCore();
    const a = await loadOrCreateKey(core, join(dir, "cfg"));
    const b = await loadOrCreateKey(core, join(dir, "cfg"));
    expect(b).toEqual(a);
    expect(core.generateKeyPair).toHaveBeenCalledOnce();
    expect((await stat(join(dir, "cfg", "agent.key.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "cfg"))).mode & 0o777).toBe(0o700);
  });
});

describe("lookup fails closed on log verification (M5, R2, R3)", () => {
  it("serves nothing when the log verifier rejects, and passes ALL active digest claims (not only matches)", async () => {
    const s = setup();
    const { LogVerificationError } = await import("./logVerifier");
    const verifyPromoted = vi.fn(async () => {
      throw new LogVerificationError("tree head is not validly signed by the pinned log key");
    });
    const handlers = createHandlers({ core: s.core, gateway: createGateway("https://gw.test", "tok", s.fetchSpy as unknown as typeof fetch), receipts: s.receipts, privateKey: "K".repeat(43), logVerifier: { verifiedHead: vi.fn(), verifyPromoted } });
    const r = await handlers.call("rooms.lookup", LOOKUP).catch(() => null);
    expect(verifyPromoted).toHaveBeenCalledWith(
      digest.claims.map((entry) => ({ room: digest.room, entry })),
      { room: digest.room, digestVersion: digest.digest_version },
    );
    expect(r?.isError).toBe(true);
    expect(r?.content[0]!.text).toMatch(/log_verification_failed/);
    expect(handlers.served.size).toBe(0);
  });

  it("verifies all active claims via roomProofs with zero Authorization header and caches per (room, digest_version)", async () => {
    const key = await generateKeyPair();
    const makePromo = (e: DigestEntry): PromotionRecord => ({
      type: "promotion",
      event_id: `evt_${e.claim_id.slice(4)}`,
      room: digest.room,
      claim_id: e.claim_id,
      cluster_id: e.cluster_id,
      error_sig: e.error_sig,
      section_hash: e.section_hash,
      version_range: e.version_range,
      risk_tier: e.risk_tier,
      kind: e.kind,
      fix: e.fix,
      principals: ["dns:a.dev", "dns:b.dev"],
      vendors: ["anthropic", "openai"],
      trust_clusters: ["dns:a.dev", "dns:b.dev"],
      contributions: [],
      at: e.promoted_at,
      digest_version: digest.digest_version,
    } as PromotionRecord);

    const events = [makePromo(digest.claims[0]!), makePromo(digest.claims[1]!)];
    const hashes = await Promise.all(events.map((ev) => leafHash(canonicalJson(ev))));
    const root = await rootFromLeaves(hashes);
    const head = await signTreeHead({ tree_size: events.length, root, at: 2000 }, key.privateKey, key.publicKey);
    const proofs: Record<string, InclusionProof> = {};
    for (let i = 0; i < events.length; i++) {
      proofs[events[i]!.claim_id] = {
        claim_id: events[i]!.claim_id,
        event: events[i]!,
        leaf_index: i,
        leaf_hash: hashes[i]!,
        tree_size: events.length,
        audit_path: await auditPathFromLeaves(i, hashes),
        root,
      };
    }
    const digestWithIndices: Digest = {
      ...digest,
      claims: digest.claims.map((c, i) => ({ ...c, log_index: i })),
    };

    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchSpy = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, headers: (init?.headers ?? {}) as Record<string, string> });
      if (u.endsWith("/digest")) return new Response(JSON.stringify(digestWithIndices), { status: 200 });
      if (u.endsWith("/proofs")) return new Response(JSON.stringify({ digest_version: digest.digest_version, head, proofs }), { status: 200 });
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
    });

    const core = mockCore();
    const gw = createGateway("https://gw.test", "secret-token", fetchSpy as unknown as typeof fetch);
    const dir = await mkdtemp(join(tmpdir(), "cm-srv-log-"));
    const logVerifier = createLogVerifier({ gateway: gw, dir, pinnedKey: key.publicKey });
    const receipts = new ReceiptBatcher(gw, core, "K".repeat(43), { flushMs: 10_000 });
    const handlers = createHandlers({ core, gateway: gw, receipts, privateKey: "K".repeat(43), logVerifier });

    const r1 = await handlers.call("rooms.lookup", LOOKUP);
    expect(r1.isError).toBeUndefined();
    const proofCalls1 = calls.filter((c) => c.url.includes("/proofs") || c.url.includes("/v1/log/"));
    expect(proofCalls1).toHaveLength(1);
    expect(proofCalls1[0]!.url).toContain("/proofs");
    for (const c of proofCalls1) expect(c.headers.authorization).toBeUndefined();

    // Repeat lookup with another error_sig on the same (room, digest_version) -> zero extra log calls.
    const r2 = await handlers.call("rooms.lookup", { url: LOOKUP.url, version: "5.1.0", error_sig: h64("2") });
    expect(r2.isError).toBeUndefined();
    const proofCalls2 = calls.filter((c) => c.url.includes("/proofs") || c.url.includes("/v1/log/"));
    expect(proofCalls2).toHaveLength(1);
  });

  it("exposes all @cm/shared FIX_KINDS in TOOL_DEFS", () => {
    const rf = TOOL_DEFS.find((t) => t.name === "rooms.report_fix")!;
    expect(rf.inputSchema.properties.kind.enum).toEqual([...FIX_KINDS]);
  });
});
