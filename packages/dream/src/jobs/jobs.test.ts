import { describe, expect, it, vi } from "vitest";
import { CANDIDATE_SHARE, CLAIM_ID_RE, canonicalJson, computeReputation, leafHash, trustEdgesFromCounts, type KindedFix, type LogEntry, type ReputationOverrideRecord } from "@cm/shared";
import { clusterNearMatches, looseCanonical, type NearMatchInput } from "./cluster";
import { applyProposal, generalise, pendingProposals, type PromotedClaimView } from "./generalise";
import { createStubSandboxRunner, createHttpSandboxRunner, parseProbeResult, sandboxProbe } from "./sandbox";
import { sectionHash } from "@cm/client-core";
import { defaultPageHashes, fetchPageGuarded, isFetchableUrl, isPublicHostname, listSectionRefs, retireStale, roomUrl } from "./retire";
import { DEFAULT_ALLOWLIST } from "@cm/client-core";
import { precomputeDigests, selectHotRooms } from "./digests";
import { bucketCount, isValidGapReport, mineFailures, type FailureClusterStat } from "./failures";
import { buildReputationEdges, graduatedCandidates, nightlyReputation, syncOverridePrincipals } from "./reputation";
import { MemoryGraphStore } from "../graph/memory";
import { ingestCandidates, ingestEvent, ingestReceipts } from "../graph/ingest";
import { nodeIds } from "../graph/types";
import { HEX_A, HEX_B, HEX_C, clmId, demotion, promotion } from "../testutil";

const ACME = { ...DEFAULT_ALLOWLIST, origins: [...DEFAULT_ALLOWLIST.origins, "docs.acme.dev"] };

const hdr = (n: number, o: Partial<NearMatchInput> & { fix?: unknown } = {}): NearMatchInput =>
  ({
    claim_id: clmId(n),
    room: "web:docs.acme.dev/a",
    error_sig: HEX_A,
    version_range: ">=5.0.0 <6",
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "x-idempotency-key", value_kind: "uuid" },
    evidence: { before_status: 400, after_status: 200 },
    org: "o" + n,
    ...o,
  }) as NearMatchInput;

describe("clusterNearMatches", () => {
  it("merges variants whose loose canonical forms agree, without promoting", () => {
    const a = hdr(1);
    const b = hdr(2, { fix: { symbol: "`POST /V2/charge/?x=1`", header: "X-Idempotency-Key;", value_kind: "uuid" } } as never);
    const c = hdr(3, { fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" } } as never);
    expect(looseCanonical(a as KindedFix)).toBe(looseCanonical(b as KindedFix));
    const rep = clusterNearMatches([a, b, c]);
    expect(rep.recommendations).toEqual([
      expect.objectContaining({ action: "merge", claim_ids: [clmId(1), clmId(2), clmId(3)].sort(), kind: "add_header" }),
    ]);
    expect(JSON.stringify(rep)).not.toContain("promot");
  });

  it("flags a genuine split: two valid fixes with overlapping versions", () => {
    const rep = clusterNearMatches([
      hdr(1),
      hdr(2),
      hdr(3, { kind: "rename_param", fix: { symbol: "POST /v2/charge", from: "key", to: "idempotency_key" } } as never),
    ]);
    expect(rep.recommendations).toHaveLength(1);
    const r = rep.recommendations[0]!;
    expect(r.action).toBe("split");
    if (r.action === "split") {
      expect(r.variants.map((v) => v.claim_ids.length).sort()).toEqual([1, 2]);
      expect(r.variants.find((v) => v.kind === "add_header")!.orgs).toBe(2);
    }
  });

  it("does not split disjoint version ranges, and discards fixes that did not work", () => {
    const rep = clusterNearMatches([
      hdr(1),
      hdr(2, { version_range: ">=6.0.0 <7", kind: "rename_param", fix: { symbol: "POST /v2/charge", from: "a", to: "b" } } as never),
      hdr(3, { kind: "rename_param", fix: { symbol: "POST /v2/charge", from: "c", to: "d" }, evidence: { before_status: 400, after_status: 500 } } as never),
    ]);
    expect(rep.recommendations).toEqual([]);
    expect(rep.discarded).toEqual([clmId(3)]);
  });

  it("never mixes rooms or error signatures", () => {
    const rep = clusterNearMatches([hdr(1), hdr(2, { room: "web:docs.acme.dev/b", kind: "rename_param", fix: { symbol: "x", from: "a", to: "b" } } as never)]);
    expect(rep.recommendations).toEqual([]);
  });
});

const view = (n: number, path: string, o: Record<string, unknown> = {}): PromotedClaimView =>
  ({
    claim_id: clmId(n),
    room: `web:docs.acme.dev${path}`,
    error_sig: HEX_A,
    version_range: ">=5.0.0 <6",
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
    state: "active",
    ...o,
  }) as PromotedClaimView;

describe("generalise", () => {
  const rooms = [view(1, "/api/charge"), view(2, "/api/refund"), view(3, "/api/payout")];

  it("proposes an unserved dreamed site-level claim with derived_from sources", async () => {
    const [p, ...rest] = await generalise(rooms);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ origin: "dreamed", served: false, prefix: "/api", room: "web:docs.acme.dev/api", kind: "add_header" });
    expect(p!.derived_from).toEqual([clmId(1), clmId(2), clmId(3)]);
    expect(p!.claim_id).toMatch(CLAIM_ID_RE);
    expect((await generalise(rooms))[0]!.claim_id).toBe(p!.claim_id); // deterministic
    expect(p!.fix).toMatchObject({ header: "x-idempotency-key" }); // canonical
  });

  it("needs enough rooms under the prefix, active claims, and web rooms", async () => {
    expect(await generalise(rooms.slice(0, 2))).toEqual([]);
    expect(await generalise([...rooms.slice(0, 2), view(3, "/api/payout", { state: "retired" })])).toEqual([]);
    expect(await generalise([...rooms.slice(0, 2), view(3, "/guide/x")])).toEqual([]);
    expect(await generalise([...rooms.slice(0, 2), view(3, "/api/payout", { error_sig: HEX_B })])).toEqual([]);
    expect(await generalise(rooms, { minRooms: 4 })).toEqual([]);
  });

  it("prefers the deepest prefix", async () => {
    const deep = [view(1, "/api/v2/a"), view(2, "/api/v2/b"), view(3, "/api/v2/c"), view(4, "/api/v1/z")];
    const ps = await generalise(deep);
    expect(ps.map((p) => p.prefix)).toEqual(["/api/v2"]);
  });

  it("root prefix only when allowed", async () => {
    const wide = [view(1, "/a"), view(2, "/b"), view(3, "/c")];
    expect(await generalise(wide)).toEqual([]);
    expect((await generalise(wide, { allowRoot: true }))[0]!.prefix).toBe("/");
  });

  it("applyProposal writes a dreamed, unserved claim with derived_from edges, idempotently", async () => {
    const store = new MemoryGraphStore();
    const [p] = await generalise(rooms);
    expect(await applyProposal(store, p!, 10)).toBe(true);
    expect(await applyProposal(store, p!, 11)).toBe(false);
    const node = (await store.getNode(nodeIds.claim(p!.claim_id)))!;
    expect(node.origin).toBe("dreamed");
    expect(node.sandbox_verified).toBe(false);
    expect((await store.edgesFrom(node.id, { type: "derived_from" })).map((e) => e.dst).sort()).toEqual(
      rooms.map((r) => nodeIds.claim(r.claim_id)).sort(),
    );
    expect(await store.servedClaims()).toHaveLength(0);
    expect((await pendingProposals(store)).map((x) => x.key)).toEqual([p!.key]);
  });
});

describe("sandboxProbe", () => {
  async function setup() {
    const store = new MemoryGraphStore();
    const [p] = await generalise([view(1, "/api/a"), view(2, "/api/b"), view(3, "/api/c")]);
    await applyProposal(store, p!, 10);
    return { store, p: p! };
  }

  it("on pass marks the graph claim servable (never calls a room), with a deterministic opId", async () => {
    const { store, p } = await setup();
    const runner = createStubSandboxRunner(true);
    const out = await sandboxProbe(p, { runner, store });
    expect(out.status).toBe("passed");
    expect((out as { opId: string }).opId).toMatch(/^op_[0-9a-f]{32}$/);
    expect((await store.servedClaims()).map((n) => n.id)).toEqual([nodeIds.claim(p.claim_id)]);
    const again = await sandboxProbe(p, { runner, store });
    expect((again as { opId: string }).opId).toBe((out as { opId: string }).opId);
  });

  it("does not call the room or serve on failure, bad evidence, mismatch or runner error", async () => {
    const { store, p } = await setup();
    const cases = [
      createStubSandboxRunner(false),
      createStubSandboxRunner(() => ({ passed: true, before_status: 200, after_status: 200 })),
      createStubSandboxRunner(() => ({ passed: true, after_status: 500 })),
      createStubSandboxRunner(() => ({ passed: true, probe_id: "other" })),
      { run: async () => Promise.reject(new Error("boom")) },
    ];
    for (const runner of cases) {
      const out = await sandboxProbe(p, { runner, store });
      expect(out.status).not.toBe("passed");
    }
    expect(await store.servedClaims()).toHaveLength(0);
  });

  it("http runner posts the typed request and validates the reply", async () => {
    const { p } = await setup();
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ probe_id: p.key, passed: true, before_status: 400, after_status: 200, runner: "vm-1", duration_ms: 5 }));
    }) as unknown as typeof fetch;
    const r = await createHttpSandboxRunner({ url: "https://sbx.test/run", token: "t", fetch: f }).run({
      probe_id: p.key, room: p.room, claim_id: p.claim_id, error_sig: p.error_sig, kind: p.kind, fix: p.fix, version_range: p.version_range, derived_from: p.derived_from,
    });
    expect(r.passed).toBe(true);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer t");
    const bad = (async () => new Response(JSON.stringify({ passed: "yes" }))) as unknown as typeof fetch;
    await expect(createHttpSandboxRunner({ url: "https://x", fetch: bad }).run({} as never)).rejects.toThrow(/malformed/);
    const down = (async () => new Response("", { status: 502 })) as unknown as typeof fetch;
    await expect(createHttpSandboxRunner({ url: "https://x", fetch: down }).run({} as never)).rejects.toThrow(/502/);
    expect(parseProbeResult({ probe_id: "a", passed: true, before_status: 400, after_status: 200, runner: "has space", duration_ms: 1 }, "a")).toBeNull();
    expect(parseProbeResult({ probe_id: "a", passed: true, before_status: 400, after_status: 200, runner: "ok" }, "b")).toBeNull();
    expect(parseProbeResult({ probe_id: "a", passed: true, before_status: 400, after_status: 200, runner: "ok" }, "a")).toMatchObject({ probe_id: "a", passed: true });
  });
});

describe("retire", () => {
  it("page hashes come from client-core: markup, timestamps and nav do not move them", async () => {
    const a = `<nav>Home | Docs</nav><main><h2>Charge</h2><p>Send <b>POST</b> /v2/charge.</p><p>Last updated: 2026-01-01</p><script>x()</script></main>`;
    const b = `<nav>Different nav</nav><main><h2>Charge</h2>\n<p>Send   POST /v2/charge.</p><p>Last updated: 2026-12-12 10:00</p></main>`;
    expect(await defaultPageHashes(a)).toEqual(await defaultPageHashes(b));
    expect(await defaultPageHashes(a)).toEqual([await sectionHash("Charge Send POST /v2/charge.")]);
    expect(await defaultPageHashes("<h2>Other</h2><p>Send POST /v2/charge.</p>")).not.toEqual(await defaultPageHashes(a));
  });

  it("calls retireBySection only when the bound section is gone from the page, with stable opIds", async () => {
    const html = "<main><h2>Intro</h2><p>hello</p><h2>Charge</h2><p>v1</p></main>";
    const [, hash] = await defaultPageHashes(html);
    const refs = [
      { room: "web:docs.acme.dev/same", section_hash: hash!, url: "https://docs.acme.dev/same" },
      { room: "web:docs.acme.dev/changed", section_hash: HEX_B, url: "https://docs.acme.dev/changed" },
      { room: "web:docs.acme.dev/gone", section_hash: HEX_B, url: "https://docs.acme.dev/gone" },
      { room: "web:docs.acme.dev/err", section_hash: HEX_B, url: "https://docs.acme.dev/err" },
    ];
    const retire = vi.fn(async (_r: string, _h: string, _o: string) => 2);
    const deps = {
      fetchSection: async (r: { url: string }) => {
        if (r.url.endsWith("gone")) return null;
        if (r.url.endsWith("err")) throw new Error("x");
        return html;
      },
      retireBySection: retire,
    };
    const out = await retireStale(refs, deps);
    expect(out.map((o) => o.status)).toEqual(["unchanged", "changed", "fetch_failed", "error"]);
    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith("web:docs.acme.dev/changed", HEX_B, expect.stringMatching(/^op_/));
    await retireStale(refs, deps);
    expect(retire.mock.calls[0]![2]).toBe(retire.mock.calls[1]![2]);
  });

  it("a merged docs PR retires via retireMerged without fetching", async () => {
    const merged = vi.fn(async () => 1);
    const retire = vi.fn(async () => 1);
    const fetchSection = vi.fn(async () => "<p>x</p>");
    const out = await retireStale([{ room: "web:docs.acme.dev/x", section_hash: HEX_A, url: "u", merged: true }], {
      fetchSection,
      retireBySection: retire,
      retireMerged: merged,
    });
    expect(out[0]).toMatchObject({ status: "merged", claims_changed: 1 });
    expect(merged).toHaveBeenCalledWith("web:docs.acme.dev/x", HEX_A, expect.stringMatching(/^op_/));
    expect(fetchSection).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
  });

  it("uses an injected page-hash function", async () => {
    const retire = vi.fn(async () => 1);
    const out = await retireStale([{ room: "r", section_hash: HEX_A, url: "u" }], {
      fetchSection: async () => "anything",
      pageHashes: async () => [HEX_B, HEX_A],
      retireBySection: retire,
    });
    expect(out[0]!.status).toBe("unchanged");
    expect(retire).not.toHaveBeenCalled();
  });

  it("lists section refs from the graph (live converged claims of allowlisted origins only)", async () => {
    const s = new MemoryGraphStore();
    await ingestEvent(s, promotion(1));
    await ingestEvent(s, promotion(2, { room: "pkg:npm/acme" } as never));
    await ingestEvent(s, promotion(3, { room: "web:docs.stripe.com/api", claim_id: clmId(3) } as never));
    // docs.acme.dev is not on the published allowlist; docs.stripe.com is.
    expect(await listSectionRefs(s)).toEqual([{ room: "web:docs.stripe.com/api", section_hash: HEX_B, url: "https://docs.stripe.com/api" }]);
    expect(await listSectionRefs(s, ACME)).toContainEqual({ room: "web:docs.acme.dev/api/charge", section_hash: HEX_B, url: "https://docs.acme.dev/api/charge" });
    expect(roomUrl("pkg:npm/acme")).toBeNull();
  });

  it("fetch guard: https + allowlist + public host only (L10)", () => {
    expect(isFetchableUrl("https://docs.stripe.com/api")).toBe(true);
    expect(isFetchableUrl("http://docs.stripe.com/api")).toBe(false);
    expect(isFetchableUrl("https://docs.stripe.com:8443/api")).toBe(false);
    expect(isFetchableUrl("https://user:pw@docs.stripe.com/api")).toBe(false);
    expect(isFetchableUrl("https://evil.example.org/")).toBe(false);
    // demo.rooms.local is allowlisted for the extension, but .local is link-local (mDNS): never fetched.
    expect(DEFAULT_ALLOWLIST.origins).toContain("demo.rooms.local");
    expect(isFetchableUrl("https://demo.rooms.local/")).toBe(false);
    const all = { ...DEFAULT_ALLOWLIST, origins: ["*.dev", "127.0.0.1", "localhost", "169.254.169.254", "metadata.google.internal", "[::1]", "2130706433", "0x7f.1", "a.lan", "x.home.arpa", "foo.localhost"] };
    for (const h of ["127.0.0.1", "localhost", "169.254.169.254", "metadata.google.internal", "[::1]", "2130706433", "0x7f.1", "a.lan", "x.home.arpa", "foo.localhost", "10.0.0.1"])
      expect(isFetchableUrl(`https://${h}/`, all), h).toBe(false);
    expect(isFetchableUrl("https://docs.acme.dev/", all)).toBe(true);
    expect(isPublicHostname("docs.acme.dev")).toBe(true);
    expect(isPublicHostname("dev")).toBe(false);
    expect(isPublicHostname("1.2.3.4")).toBe(false);
    expect(isPublicHostname("a..b")).toBe(false);
  });

  it("fetchPageGuarded re-checks every redirect hop and never fetches refused URLs", async () => {
    const seen: string[] = [];
    const f = (async (u: string) => {
      seen.push(u);
      if (u === "https://docs.stripe.com/a") return new Response(null, { status: 301, headers: { location: "/b" } });
      if (u === "https://docs.stripe.com/b") return new Response("<h2>ok</h2>");
      if (u === "https://docs.stripe.com/evil") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    expect(await fetchPageGuarded("https://docs.stripe.com/a", f)).toBe("<h2>ok</h2>");
    expect(await fetchPageGuarded("https://docs.stripe.com/evil", f)).toBeNull();
    expect(await fetchPageGuarded("https://127.0.0.1/", f)).toBeNull();
    expect(seen).toEqual(["https://docs.stripe.com/a", "https://docs.stripe.com/b", "https://docs.stripe.com/evil"]);
  });
});

describe("precomputeDigests", () => {
  it("warms rooms with bounded concurrency and reports failures", async () => {
    let live = 0;
    let max = 0;
    const warm = async (r: string) => {
      live++;
      max = Math.max(max, live);
      await new Promise((r2) => setTimeout(r2, 2));
      live--;
      if (r === "bad") throw new Error("nope");
    };
    const res = await precomputeDigests(["a", "b", "c", "bad", "a", "d"], warm, { concurrency: 2 });
    expect(res.warmed).toEqual(["a", "b", "c", "d"]);
    expect(res.failed).toEqual([{ room: "bad", error: "nope" }]);
    expect(max).toBeLessThanOrEqual(2);
  });

  it("selects hot rooms by live claim count", async () => {
    const s = new MemoryGraphStore();
    await ingestEvent(s, promotion(1));
    await ingestEvent(s, promotion(2));
    await ingestEvent(s, promotion(3, { room: "web:docs.acme.dev/other" } as never));
    await ingestEvent(s, promotion(4, { room: "web:docs.acme.dev/dead" } as never));
    await ingestEvent(s, { ...demotion(5, 4), type: "retirement", to: "retired", reason: "superseded" } as never);
    expect(await selectHotRooms(s, 5)).toEqual(["web:docs.acme.dev/api/charge", "web:docs.acme.dev/other"]);
    expect(await selectHotRooms(s, 1)).toEqual(["web:docs.acme.dev/api/charge"]);
  });
});

describe("mineFailures", () => {
  const NOW = 100 * 86_400_000;
  const st = (o: Partial<FailureClusterStat> = {}): FailureClusterStat => ({
    room: "web:docs.acme.dev/api",
    error_sig: HEX_A,
    kind: "add_header",
    reports: 6,
    orgs: 2,
    variants: 1,
    first_seen: NOW - 30 * 86_400_000,
    last_seen: NOW - 1000,
    ...o,
  });

  it("builds a closed, typed report per site", () => {
    const reports = mineFailures(
      [st(), st({ error_sig: HEX_B, variants: 2, orgs: 4 }), st({ error_sig: HEX_C, kind: null }), st({ room: "pkg:npm/acme", error_sig: HEX_C })],
      { now: NOW },
    );
    expect(reports.map((r) => r.site)).toEqual(["docs.acme.dev", "pkg:npm/acme"]);
    expect(reports.every(isValidGapReport)).toBe(true);
    const gaps = reports[0]!.gaps;
    expect(gaps.map((g) => g.reason).sort()).toEqual(["below_threshold", "no_fix_proposed", "split_fixes"]);
    expect(gaps.find((g) => g.reason === "below_threshold")!.needed_orgs).toBe(3);
    expect(JSON.stringify(reports)).not.toMatch(/error_norm|message|text/);
  });

  it("skips young, tiny, converging and malformed clusters", () => {
    const reports = mineFailures(
      [
        st({ first_seen: NOW - 1000 }),
        st({ reports: 1 }),
        st({ orgs: 1, reports: 40 }), // one organisation, however many reports: never published (M10)
        st({ orgs: 3 }), // enough orgs for tier 1: not a gap
        st({ error_sig: "nothex" }),
        st({ room: "not a room" }),
        st({ kind: "exec_step" as never }),
        st({ reports: NaN }),
      ],
      { now: NOW },
    );
    expect(reports).toEqual([]);
  });

  it("k-anonymity: minOrgs cannot go below 2; counts bucketed; timestamps rounded to the day", () => {
    expect(mineFailures([st({ orgs: 1 })], { now: NOW, minOrgs: 1 })).toEqual([]);
    expect(mineFailures([st({ variants: 2, orgs: 3 })], { now: NOW, minOrgs: 4 })).toEqual([]);
    const [r] = mineFailures([st({ reports: 37, orgs: 7, variants: 2, first_seen: NOW - 9 * 86_400_000 + 12_345, last_seen: NOW - 5 })], { now: NOW + 999 });
    const g = r!.gaps[0]!;
    expect(g).toMatchObject({ reports: 25, orgs: 5, variants: 2 });
    expect(g.first_seen % 86_400_000).toBe(0);
    expect(g.last_seen).toBe(NOW - 86_400_000);
    expect(r!.generated_at).toBe(NOW);
    expect([0, 1, 2, 3, 4, 5, 9, 10, 24, 99, 100, 5000].map(bucketCount)).toEqual([0, 1, 2, 3, 3, 5, 5, 10, 10, 50, 100, 1000]);
  });

  it("isValidGapReport rejects extra free-text keys", () => {
    const [r] = mineFailures([st()], { now: NOW });
    expect(isValidGapReport(r)).toBe(true);
    expect(isValidGapReport({ ...r!, note: "hi" })).toBe(false);
    expect(isValidGapReport({ ...r!, gaps: [{ ...r!.gaps[0]!, error_norm: "x" }] })).toBe(false);
  });
});

describe("nightlyReputation", () => {
  async function seeded() {
    const s = new MemoryGraphStore();
    await ingestEvent(s, promotion(1)); // converged by a.dev, b.dev, gh:c
    const base = { version: "5.0.1", env_hash: "e".repeat(64) };
    await ingestReceipts(s, [
      { claim_id: clmId(1), org: "dns:a.dev", resolved: true, at: 10, ...base },
      { claim_id: clmId(1), org: "gh:rater", resolved: true, at: 11, ...base },
      { claim_id: clmId(1), org: "gh:rater", resolved: false, at: 12, ...base },
    ]);
    return s;
  }

  it("builds rater -> ratee edges, excluding self-ratings, one receipt per (org, claim): the latest wins (N7)", async () => {
    const edges = await buildReputationEdges(await seeded());
    // gh:rater's later receipt (resolved: false) replaces its first one.
    expect(edges).toContainEqual({ rater: "gh:rater", ratee: "dns:a.dev", positive: 0, negative: 1 });
    expect(edges).toContainEqual({ rater: "dns:a.dev", ratee: "dns:b.dev", positive: 1, negative: 0 });
    expect(edges.some((e) => e.rater === e.ratee)).toBe(false);
    expect(await buildReputationEdges(await seeded(), 11)).toEqual(
      expect.arrayContaining([{ rater: "gh:rater", ratee: "gh:c", positive: 0, negative: 1 }]),
    );
    expect((await buildReputationEdges(await seeded(), 11)).some((e) => e.rater === "dns:a.dev")).toBe(false);
  });

  it("feeds the injected algorithm and writes results with stable opIds", async () => {
    const store = await seeded();
    const compute = vi.fn(async () => new Map([["dns:a.dev", { score: 0.7, cluster: "t1" }], ["bad", { score: 3, cluster: "t" }]]));
    const set = vi.fn(async (_o: string, _s: number, _c: string, _id: string) => {});
    const run = await nightlyReputation({ store, computeReputation: compute, setReputation: set, day: "2026-12-14" });
    expect(run.updated).toEqual(["dns:a.dev"]);
    expect(run.failed).toEqual(["bad"]);
    expect(set).toHaveBeenCalledWith("dns:a.dev", 0.7, "t1", expect.stringMatching(/^op_/));
    await nightlyReputation({ store, computeReputation: compute, setReputation: set, day: "2026-12-14" });
    expect(set.mock.calls[0]![3]).toBe(set.mock.calls[1]![3]);
  });

  it("runs with zero edges so founders get their bootstrap scores (H5)", async () => {
    const compute = vi.fn(async () => ({ "dns:founder.dev": { score: 0.5, cluster: "c:f" } }));
    const set = vi.fn(async () => {});
    const run = await nightlyReputation({ store: new MemoryGraphStore(), computeReputation: compute, setReputation: set, day: "d" });
    expect(run.edges).toBe(0);
    expect(compute).toHaveBeenCalledWith([], []);
    expect(run.updated).toEqual(["dns:founder.dev"]);
    expect(set).toHaveBeenCalledWith("dns:founder.dev", 0.5, "c:f", expect.stringMatching(/^op_/));
  });

  it("passes the server's attestation back with the score it covers (N9)", async () => {
    const compute = vi.fn(async () => ({ "dns:founder.dev": { score: 0.5, cluster: "c:f", attest: "123.abc" } }));
    const set = vi.fn(async () => {});
    await nightlyReputation({ store: new MemoryGraphStore(), computeReputation: compute, setReputation: set, day: "d" });
    expect(set).toHaveBeenCalledWith("dns:founder.dev", 0.5, "c:f", expect.stringMatching(/^op_/), "123.abc");
  });
});

describe("promotion candidates in reputation (N1) and known principals (N5)", () => {
  const base = { version: "5.0.1", env_hash: "e".repeat(64) };
  const COMMIT = "c".repeat(64);
  async function withCandidates(cands: string[]) {
    const s = new MemoryGraphStore();
    await ingestEvent(s, promotion(1, { candidates_commitment: COMMIT })); // counted: a.dev, b.dev, gh:c
    expect(await ingestCandidates(s, clmId(1), COMMIT, cands)).toEqual({ applied: true, edges: cands.length });
    return s;
  }
  /** The production algorithm, as RoomsService.computeReputation runs it. */
  const eigen = (founders: string[]) => (edges: Array<{ rater: string; ratee: string; positive: number; negative: number }>, principals: string[]) => {
    const r = computeReputation(trustEdgesFromCounts(edges), founders, {}, [...founders, ...principals]);
    return new Map([...r.principals].map(([o, v]) => [o, { score: v.score, cluster: v.cluster }]));
  };

  it("a receipt rates (graduated) candidates with CANDIDATE_SHARE / |C| on top of the counted orgs' full weight", async () => {
    const receipts = (n: number) =>
      ["dns:a.dev", "dns:b.dev"].map((org) => ({ claim_id: clmId(n), org, resolved: true, at: 10, ...base }));
    const plain = await buildReputationEdges(await (async () => {
      const s = new MemoryGraphStore();
      for (const n of [1, 2]) await ingestEvent(s, promotion(n));
      await ingestReceipts(s, [...receipts(1), ...receipts(2)]);
      return s;
    })());
    const s = await withCandidates(["gh:x", "gh:y"]);
    await ingestEvent(s, promotion(2, { candidates_commitment: COMMIT }));
    await ingestCandidates(s, clmId(2), COMMIT, ["gh:x", "gh:y"]);
    await ingestReceipts(s, [...receipts(1), ...receipts(2)]);
    // R1: two trusted raters in two trust clusters, over two claims: both candidates graduate.
    const raters = new Map([
      ["dns:a.dev", { score: 1, cluster: "c:a" }],
      ["dns:b.dev", { score: 1, cluster: "c:b" }],
    ]);
    const edges = await buildReputationEdges(s, 0, raters);
    // Counted ratees keep exactly what they had without candidates.
    for (const e of plain) expect(edges).toContainEqual(e);
    expect(edges).toContainEqual({ rater: "dns:a.dev", ratee: "gh:x", positive: 2 * (CANDIDATE_SHARE / 2), negative: 0 });
    expect(edges).toContainEqual({ rater: "dns:a.dev", ratee: "gh:y", positive: 2 * (CANDIDATE_SHARE / 2), negative: 0 });
    // Without the raters' standings no candidate edge is built at all.
    expect(await buildReputationEdges(s)).toEqual(plain);
  });

  it("candidate edges must match the logged commitment; counted orgs are never candidates; idempotent", async () => {
    const s = new MemoryGraphStore();
    expect(await ingestCandidates(s, clmId(1), COMMIT, ["gh:x"])).toEqual({ applied: false, reason: "claim_unknown" });
    await ingestEvent(s, promotion(1, { candidates_commitment: COMMIT }));
    expect(await ingestCandidates(s, clmId(1), "d".repeat(64), ["gh:x"])).toEqual({ applied: false, reason: "commitment_mismatch" });
    expect(await ingestCandidates(s, clmId(1), COMMIT, ["gh:x", "dns:a.dev"])).toEqual({ applied: true, edges: 1 });
    expect(await ingestCandidates(s, clmId(1), COMMIT, ["gh:x"])).toEqual({ applied: false, reason: "duplicate" });
    const s2 = new MemoryGraphStore();
    await ingestEvent(s2, promotion(1)); // logged before fix round 2: no commitment, no candidates
    expect(await ingestCandidates(s2, clmId(1), COMMIT, ["gh:x"])).toEqual({ applied: false, reason: "no_commitment" });
  });

  it("trusted receipts lift a candidate above the counted floor; zero-trust (Sybil) raters lift nobody", async () => {
    const founders = ["dns:a.dev", "dns:b.dev", "gh:c"];
    const s = await withCandidates(["gh:cand"]);
    // R1: graduation needs two claims: gh:cand is also the sole candidate of claim 3, confirmed by the same founders.
    await ingestEvent(s, promotion(3, { candidates_commitment: COMMIT }));
    await ingestCandidates(s, clmId(3), COMMIT, ["gh:cand"]);
    await ingestReceipts(s, ["dns:a.dev", "dns:b.dev"].map((org) => ({ claim_id: clmId(3), org, resolved: true, at: 10, ...base })));
    // Sybil raters (no trust) confirm a second claim whose only candidate is gh:sybcand.
    await ingestEvent(s, promotion(2, { candidates_commitment: COMMIT, principals: ["gh:s1", "gh:s2", "gh:s3"], contributions: [] }));
    await ingestCandidates(s, clmId(2), COMMIT, ["gh:sybcand"]);
    await ingestReceipts(s, [
      { claim_id: clmId(1), org: "dns:a.dev", resolved: true, at: 10, ...base },
      { claim_id: clmId(1), org: "dns:b.dev", resolved: true, at: 10, ...base },
      ...["gh:s1", "gh:s2", "gh:s3", "gh:s4"].map((org) => ({ claim_id: clmId(2), org, resolved: true, at: 10, ...base })),
    ]);
    const writes = new Map<string, number>();
    await nightlyReputation({
      store: s,
      day: "d",
      computeReputation: eigen(founders),
      setReputation: async (o, score) => void writes.set(o, score),
    });
    expect(writes.get("gh:cand")!).toBeGreaterThanOrEqual(0.01); // COUNTED_SCORE_FLOOR: counts on later claims
    expect(writes.get("gh:sybcand")).toBe(0);
    for (const o of ["gh:s1", "gh:s2", "gh:s3", "gh:s4"]) expect(writes.get(o)).toBe(0);
  });

  it("N5: an org scored before and absent from the edges is written back as 0 (removed founder)", async () => {
    const s = new MemoryGraphStore();
    const writes: Array<[string, number]> = [];
    const set = async (o: string, score: number) => void writes.push([o, score]);
    await nightlyReputation({ store: s, day: "d1", computeReputation: eigen(["dns:old.dev", "dns:f.dev"]), setReputation: set });
    expect(writes).toEqual(expect.arrayContaining([["dns:old.dev", 1], ["dns:f.dev", 1]]));
    writes.length = 0;
    // dns:old.dev is removed from the founding list; it has no edges.
    const compute = vi.fn(eigen(["dns:f.dev"]));
    await nightlyReputation({ store: s, day: "d2", computeReputation: compute, setReputation: set });
    expect(compute.mock.calls[0]![1]).toEqual(["dns:f.dev", "dns:old.dev"]);
    expect(writes).toContainEqual(["dns:old.dev", 0]);
    expect(writes).toContainEqual(["dns:f.dev", 1]);
  });

  it("N5: scans reputation_override log entries so override-only orgs absent from edges are zeroed", async () => {
    const s = new MemoryGraphStore();
    const ov: ReputationOverrideRecord = {
      type: "reputation_override",
      event_id: "evt_" + "0123456789ABCDEFGHJKMNPQRS",
      org: "gh:override-only",
      source: "admin",
      score: 0.9,
      cluster: "c:override",
      prev_score: null,
      prev_cluster: null,
      at: 1000,
    };
    const entries: LogEntry[] = [
      { index: 0, leaf_hash: await leafHash(canonicalJson(ov)), event: ov, appended_at: 1000 },
      { index: 1, leaf_hash: "0".repeat(64), event: { ...ov, org: "gh:tampered" }, appended_at: 1001 },
    ];
    const log = {
      head: vi.fn(async () => ({ tree_size: entries.length, root: "r".repeat(64), at: 1, log_key: "k", sig: "s" })),
      entry: vi.fn(async (i: number) => entries[i] ?? null),
    };
    const writes = new Map<string, number>();
    await nightlyReputation({
      store: s,
      log,
      day: "d1",
      computeReputation: eigen(["dns:f.dev"]),
      setReputation: async (o, score) => void writes.set(o, score),
    });
    expect(writes.get("gh:override-only")).toBe(0);
    expect(writes.has("gh:tampered")).toBe(false);
    expect(await s.getMeta("log_scan_cursor")).toBe("2");

    // Subsequent run starts from cursor=2 and does not re-read indices 0..1.
    log.entry.mockClear();
    await syncOverridePrincipals(s, log);
    expect(log.entry).not.toHaveBeenCalled();
  });

  it("clusters remove_param, rename_symbol, and move_import variants", () => {
    const a = hdr(10, { kind: "rename_symbol", fix: { from: "POST /v1/pay", to: "POST /v2/pay" } } as never);
    const b = hdr(11, { kind: "rename_symbol", fix: { from: "`post /V1/pay/?x=1`", to: "post /v2/pay/" } } as never);
    expect(looseCanonical(a as KindedFix)).toBe(looseCanonical(b as KindedFix));
    const rep = clusterNearMatches([
      a,
      b,
      hdr(12, { kind: "remove_param", fix: { symbol: "POST /v2/pay", param: "legacy" } } as never),
      hdr(13, { kind: "move_import", fix: { name: "Pay", from_module: "pkg/a", to_module: "pkg/b" } } as never),
    ]);
    expect(rep.recommendations.some((r) => r.action === "merge")).toBe(true);
    expect(rep.recommendations.some((r) => r.action === "split")).toBe(true);
  });
});

describe("R1 (review 3): candidate graduation needs 2 trust clusters x 2 claims", () => {
  const base = { version: "5.0.1", env_hash: "e".repeat(64) };
  const COMMIT = "c".repeat(64);
  const FOUNDERS = ["dns:a.dev", "dns:b.dev", "gh:c"];
  const eigen = (edges: Array<{ rater: string; ratee: string; positive: number; negative: number }>, principals: string[]) => {
    const r = computeReputation(trustEdgesFromCounts(edges), FOUNDERS, {}, [...FOUNDERS, ...principals]);
    return new Map([...r.principals].map(([o, v]) => [o, { score: v.score, cluster: v.cluster }]));
  };
  /** Claims 1..n promoted by the founders, each with `cand` as its sole candidate; `receipts` = [claim, rater] pairs. */
  async function run(n: number, receipts: Array<[number, string]>, cand = "dns:s1.attacker.com") {
    const s = new MemoryGraphStore();
    for (let i = 1; i <= n; i++) {
      await ingestEvent(s, promotion(i, { candidates_commitment: COMMIT }));
      await ingestCandidates(s, clmId(i), COMMIT, [cand]);
    }
    await ingestReceipts(s, receipts.map(([c, org]) => ({ claim_id: clmId(c), org, resolved: true, at: 10, ...base })));
    const writes = new Map<string, number>();
    const compute = vi.fn(eigen);
    await nightlyReputation({ store: s, day: "d", computeReputation: compute, setReputation: async (o, score) => void writes.set(o, score) });
    return { s, writes, compute, score: writes.get(cand) ?? 0 };
  }

  it("one founder receipt leaves a sole candidate at 0 (it would have reached ~0.1 before R1)", async () => {
    const { s, score } = await run(1, [[1, "dns:a.dev"]]);
    expect(score).toBe(0);
    expect(score).toBeLessThan(0.01);
    // The same graph with the candidate edge counted (pre-R1 behaviour) crosses the floor: the gate is what holds it.
    const raters = new Map([["dns:a.dev", { score: 1, cluster: "c:a" }]]);
    expect(await buildReputationEdges(s, 0, raters)).not.toContainEqual(expect.objectContaining({ ratee: "dns:s1.attacker.com" }));
    const pre = eigen(
      [...(await buildReputationEdges(s)), { rater: "dns:a.dev", ratee: "dns:s1.attacker.com", positive: CANDIDATE_SHARE, negative: 0 }],
      [],
    );
    expect(pre.get("dns:s1.attacker.com")!.score).toBeGreaterThanOrEqual(0.01);
  });

  it("two trust clusters on ONE claim, or ONE trust cluster over two claims, is not enough", async () => {
    expect((await run(1, [[1, "dns:a.dev"], [1, "dns:b.dev"]])).score).toBe(0);
    expect((await run(2, [[1, "dns:a.dev"], [2, "dns:a.dev"]])).score).toBe(0);
  });

  it("zero-trust raters do not count toward the clusters", async () => {
    // A founder on two claims plus Sybil raters (each its own singleton cluster, no trust) on both.
    const sybils = ["gh:syb1", "gh:syb2"];
    const r = await run(2, [[1, "dns:a.dev"], [2, "dns:a.dev"], ...sybils.flatMap((o) => [[1, o], [2, o]] as Array<[number, string]>)]);
    expect(r.score).toBe(0);
  });

  it("two trusted clusters over two claims graduate the candidate above the floor (two passes)", async () => {
    const r = await run(2, [[1, "dns:a.dev"], [2, "dns:a.dev"], [1, "dns:b.dev"], [2, "dns:b.dev"]]);
    expect(r.score).toBeGreaterThanOrEqual(0.01);
    expect(r.compute).toHaveBeenCalledTimes(2);
    // Pass 1 has no candidate edge; pass 2 has the graduated candidate's edges.
    expect(r.compute.mock.calls[0]![0].some((e) => e.ratee === "dns:s1.attacker.com")).toBe(false);
    expect(r.compute.mock.calls[1]![0].some((e) => e.ratee === "dns:s1.attacker.com")).toBe(true);
  });

  it("graduatedCandidates: trusted raters only, positive ratings only, distinct claims and clusters", () => {
    const raters = new Map([
      ["f1", { score: 1, cluster: "c:1" }],
      ["f2", { score: 0.5, cluster: "c:2" }],
      ["dust", { score: 0.005, cluster: "c:3" }],
      ["g1", { score: 0.4, cluster: "g:x" }],
      ["g2", { score: 0.4, cluster: "g:x" }],
    ]);
    const r = (claim: string, rater: string, ratee: string, resolved = true) => ({ claim, rater, ratee, resolved, w: 0.5 });
    const got = graduatedCandidates(
      [
        r("c1", "f1", "ok"), r("c2", "f2", "ok"),
        r("c1", "f1", "dustonly"), r("c2", "dust", "dustonly"),
        r("c1", "g1", "samegroup"), r("c2", "g2", "samegroup"),
        r("c1", "f1", "neg"), r("c2", "f2", "neg", false),
      ],
      raters,
    );
    expect([...got]).toEqual(["ok"]);
  });
});
