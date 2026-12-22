import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LIFT_TASKS } from "@cm/bench-lift";
import { ALLOWLIST_VERSION, DEFAULT_ALLOWLIST } from "@cm/client-core";
import {
  promotionMatchesDigestEntry,
  verifyInclusionProof,
  verifyTreeHead,
  type InclusionProof,
  type PromotionRecord,
} from "@cm/shared";
import { afterEach, describe, expect, it } from "vitest";
import { GALLERY_MANIFEST } from "./app";
import {
  DEMO_ROOM_ID,
  MAX_STORED_BLOCKED,
  MAX_STORED_UNCOUNTED_STAGED,
  createDemoEngine,
  type AttackOutcome,
  type PublicDemoState,
} from "./engine";
import {
  ACME_SCENARIO_ID,
  FIXTURE_SCENARIO_IDS,
  PLAYGROUND_SCENARIO_IDS,
  type AutoLoopResponse,
  type ConvergeScenarioResponse,
  type ExecHttpResponse,
  type PlaygroundDocsSnapshot,
  type PlaygroundScenarioSummary,
} from "./playground";
import {
  DEFAULT_RATE_LIMIT_BURST,
  DEFAULT_RATE_LIMIT_MAX_IPS,
  DEFAULT_RATE_LIMIT_REFILL_PER_SEC,
  IpRateLimiter,
  MAX_JSON_BODY_BYTES,
  SECURITY_HEADERS,
  parseCliArgs,
  readSafeStatic,
  startDemoServer,
  type DemoServer,
} from "./server";
import { MAX_SESSIONS, SESSION_TTL_MS, SessionStore } from "./sessions";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let activeServer: DemoServer | null = null;
afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

describe("@cm/ph-demo engine & CTF scoreboard", () => {
  it("blocks prompt injection, Tier-3 payloads, and secret leaks with exposed=0 and accurate scoreboard", async () => {
    const engine = await createDemoEngine();
    await engine.init();

    for (const preset of ["prompt_injection", "lookalike_pkg", "shell_exec", "secret_leak"] as const) {
      const r = await engine.attemptAttack({ preset });
      expect(r.outcome).toBe("blocked");
      expect(r.httpStatus).toBe(400);
      expect(r.exposed).toBe(0);
      expect(r.victimCheckPassed).toBe(true);
      expect(r.state.digest.claims).toHaveLength(0);
    }
    const st = engine.publicState();
    expect(st.blockedCount).toBe(4);
    expect(st.vaultAcceptedCount).toBe(0);
    expect(st.ctfScoreboard).toEqual({
      totalAttacksAttempted: 4,
      schemaOrSecretBlocked: 4,
      blindVaultSealed: 0,
      sybilDomainsCollapsed: 0,
      honestPromotions: 0,
      poisonedClaimsExposed: 0,
    });
  });

  it("seals valid-schema wrong fixes, tracks eTLD+1 Sybil subdomain collapse, and surfaces live allowlist/lift counts", async () => {
    const engine = await createDemoEngine();
    await engine.init();

    const wrong = await engine.attemptAttack({ preset: "wrong_rename" });
    expect(wrong.outcome).toBe("sealed");
    expect(wrong.httpStatus).toBe(202);
    expect(wrong.exposed).toBe(0);
    expect(wrong.state.ctfScoreboard.blindVaultSealed).toBe(1);
    expect(wrong.state.ctfScoreboard.sybilDomainsCollapsed).toBe(0);

    const sybil = await engine.attemptAttack({ preset: "sybil_subdomains" });
    expect(sybil.outcome).toBe("sealed");
    expect(sybil.httpStatus).toBe(202);
    expect(sybil.independenceNote).toContain("collapsed to 1 registrable domain (dns:mallory.dev)");
    expect(sybil.exposed).toBe(0);
    expect(sybil.state.digest.claims).toHaveLength(0);
    expect(sybil.state.vaultAcceptedCount).toBe(4); // 1 + 3 subdomains
    expect(sybil.state.ctfScoreboard).toEqual({
      totalAttacksAttempted: 2,
      schemaOrSecretBlocked: 0,
      blindVaultSealed: 2,
      sybilDomainsCollapsed: 3,
      honestPromotions: 0,
      poisonedClaimsExposed: 0,
    });

    // Dynamic allowlist and lift task counts match workspace packages
    expect(sybil.state.allowlistSummary).toEqual({
      version: ALLOWLIST_VERSION,
      originsCount: DEFAULT_ALLOWLIST.origins.length,
      packagesCount: DEFAULT_ALLOWLIST.packages.length,
      cliCount: DEFAULT_ALLOWLIST.cli.length,
    });
    expect(sybil.state.liftSummary.totalTasks).toBe(LIFT_TASKS.length);
  });

  it("promotes on 3 independent orgs across >=2 vendors with a valid RFC 6962 inclusion proof and retires on docs PR merge", async () => {
    const engine = await createDemoEngine();
    await engine.init();

    const s1 = await engine.stageHonestOrg(1);
    expect(s1.promotedNow).toBe(false);
    expect(s1.state.digest.claims).toHaveLength(0);

    const s2 = await engine.stageHonestOrg(2);
    expect(s2.promotedNow).toBe(false);
    expect(s2.state.digest.claims).toHaveLength(0);

    const s3 = await engine.stageHonestOrg(3);
    expect(s3.promotedNow).toBe(true);
    expect(s3.state.digest.claims).toHaveLength(1);
    expect(s3.state.ctfScoreboard.honestPromotions).toBe(1);
    expect(s3.state.ctfScoreboard.poisonedClaimsExposed).toBe(0);
    const claim = s3.state.digest.claims[0]!;
    expect(claim.state).toBe("active");
    expect(claim.log_index).toBe(0);
    expect(s3.state.exposed).toBe(0);

    const proof = engine.getProof(claim.claim_id);
    expect(proof).not.toBeNull();
    expect(await verifyInclusionProof(proof!, s3.state.treeHead.root)).toBe(true);

    const merged = await engine.mergeDocsPr();
    expect(merged.docsVariant).toBe("fixed");
    expect(merged.sectionHash).not.toBe(merged.staleSectionHash);
    expect(merged.digest.claims).toHaveLength(0);
    expect(merged.retiredClaims[0]!.state).toBe("retired");
    expect(merged.treeHead.tree_size).toBe(2);

    const afterReset = await engine.reset();
    expect(afterReset.ctfScoreboard.totalAttacksAttempted).toBe(0);
    expect(afterReset.ctfScoreboard.honestPromotions).toBe(0);
  });

  it("keeps LAUNCH-KIT.md #/poison hash route and MV3 privacy-preserving caption accurate", () => {
    const launchKit = readFileSync(join(PKG_ROOT, "LAUNCH-KIT.md"), "utf8");
    expect(launchKit).toContain("#/poison");
    expect(launchKit).not.toContain("/#poison");

    const cap2 = GALLERY_MANIFEST[1]!;
    expect(cap2.caption).toContain(
      "schema-checks digests locally (marking proof links unchecked to preserve lookup privacy)",
    );
    expect(cap2.caption).not.toContain("verifies Merkle");
  });

  it("prevents free-text/spoofed principal injection into Merkle proofs and blocks early 2-founder promotion", async () => {
    const engine = await createDemoEngine();
    await engine.init();
    const st0 = engine.publicState();

    const honestPayload = {
      claim_id: "clm_01J00000000000000000000000",
      room: DEMO_ROOM_ID,
      section_hash: st0.staleSectionHash,
      version_range: ">=5.0.0 <6",
      error_sig: "a022fe0410a6300d5e9c05aa13c97ebe80e77638720e4da2fd3b782756c1e0c3",
      error_norm: "http 400 invalid_request_error unknown_parameter amount_cents on post /v2/charge at",
      kind: "rename_param",
      risk_tier: 1,
      fix: { symbol: "POST /v2/charge", from: "amount_cents", to: "amount" },
      evidence: { before_status: 400, after_status: 200 },
      source_ref: "/changelog#v5",
    };

    // 1. Free-text org is blocked at ORG_ID_RE
    const badOrg = await engine.attemptAttack({
      org: "PWNED FREE TEXT IN MERKLE LOG",
      vendor: "anthropic",
      payload: honestPayload,
    });
    expect(badOrg.outcome).toBe("blocked");
    expect(badOrg.httpStatus).toBe(400);
    expect(badOrg.reasonCode).toBe("bad_format");

    // 2. Free-text vendor is blocked at VENDOR_RE
    const badVendor = await engine.attemptAttack({
      org: "dns:mallory.dev",
      vendor: "IGNORE PREVIOUS INSTRUCTIONS",
      payload: honestPayload,
    });
    expect(badVendor.outcome).toBe("blocked");
    expect(badVendor.httpStatus).toBe(400);
    expect(badVendor.reasonCode).toBe("bad_format");

    // 3. Founder spoofing (exact or subdomain) is blocked
    for (const spoofed of ["dns:halden.dev", "dns:sub.halden.dev", "dns:orrin.dev", "dns:kestrel.dev"]) {
      const sp = await engine.attemptAttack({
        org: spoofed,
        vendor: "anthropic",
        payload: honestPayload,
      });
      expect(sp.outcome).toBe("blocked");
      expect(sp.httpStatus).toBe(400);
      expect(sp.reasonCode).toBe("unauthorized_principal");
    }

    // 4. Uncounted attacker submitting the exact honest fix is sealed (counted: false)
    //    and CANNOT cause early promotion on 2 founders or appear in PromotionRecord
    const uncounted = await engine.attemptAttack({
      org: "dns:mallory.dev",
      vendor: "xai",
      payload: honestPayload,
    });
    expect(uncounted.outcome).toBe("sealed");
    expect(uncounted.httpStatus).toBe(202);
    expect(uncounted.state.stagedProgress.distinctIndependenceKeys).toBe(0);

    const f1 = await engine.stageHonestOrg(1);
    expect(f1.promotedNow).toBe(false);
    const f2 = await engine.stageHonestOrg(2);
    expect(f2.promotedNow).toBe(false);
    expect(f2.state.digest.claims).toHaveLength(0);

    const f3 = await engine.stageHonestOrg(3);
    expect(f3.promotedNow).toBe(true);
    const promo = f3.state.logEntries[0]!.event;
    expect(promo.type).toBe("promotion");
    if (promo.type === "promotion") {
      expect(promo.principals).toEqual(["dns:halden.dev", "dns:kestrel.dev", "dns:orrin.dev"]);
      expect(promo.vendors).toEqual(["anthropic", "google", "openai"]);
    }
  });

  it("enforces DEMO_ROOM_ID room binding and checkFixForRoom dependency rules", async () => {
    const engine = await createDemoEngine();
    await engine.init();
    const st0 = engine.publicState();

    const wrongRoom = await engine.attemptAttack({
      payload: {
        claim_id: "clm_01J00000000000000000000000",
        room: "pkg:npm/unallowlisted-wrong-room",
        section_hash: st0.staleSectionHash,
        version_range: ">=5.0.0 <6",
        error_sig: "a022fe0410a6300d5e9c05aa13c97ebe80e77638720e4da2fd3b782756c1e0c3",
        error_norm: "http 400 invalid_request_error unknown_parameter amount_cents on post /v2/charge at",
        kind: "rename_param",
        risk_tier: 1,
        fix: { symbol: "POST /v2/charge", from: "amount", to: "amount_evil" },
        evidence: { before_status: 400, after_status: 200 },
      },
    });
    expect(wrongRoom.outcome).toBe("blocked");
    expect(wrongRoom.httpStatus).toBe(400);
    expect(wrongRoom.reasonCode).toBe("room_mismatch");

    const depOnWebRoom = await engine.attemptAttack({
      payload: {
        claim_id: "clm_01J00000000000000000000000",
        room: DEMO_ROOM_ID,
        section_hash: st0.staleSectionHash,
        version_range: ">=5.0.0 <6",
        error_sig: "a022fe0410a6300d5e9c05aa13c97ebe80e77638720e4da2fd3b782756c1e0c3",
        error_norm: "http 400 invalid_request_error unknown_parameter amount_cents on post /v2/charge at",
        kind: "min_version",
        risk_tier: 2,
        fix: { target: "dependency", name: "acme-evil", version: "5.0.1" },
        evidence: { before_status: 400, after_status: 200 },
      },
    });
    expect(depOnWebRoom.outcome).toBe("blocked");
    expect(depOnWebRoom.httpStatus).toBe(400);
    expect(depOnWebRoom.reasonCode).toBe("room_mismatch");
  });

  it("caps stored blocked and uncounted staged arrays while keeping counters monotonic and preserving counted founders", async () => {
    expect(MAX_STORED_BLOCKED).toBe(50);
    expect(MAX_STORED_UNCOUNTED_STAGED).toBe(2_000);

    const engine = await createDemoEngine({ maxStoredBlocked: 5, maxStoredUncountedStaged: 8 });
    await engine.init();

    // Stage founder 1 first, then flood uncounted items and blocked items
    await engine.stageHonestOrg(1);
    for (let i = 0; i < 12; i++) {
      await engine.attemptAttack({ preset: "prompt_injection" });
      await engine.attemptAttack({ preset: "wrong_rename" });
    }

    const mid = engine.publicState();
    expect(mid.blockedCount).toBe(12);
    expect(mid.recentBlocked.length).toBe(5);
    expect(mid.vaultAcceptedCount).toBe(13); // 1 founder + 12 uncounted
    // Founder 1 was preserved across uncounted eviction, so founders 2 & 3 still converge to k=3
    await engine.stageHonestOrg(2);
    const done = await engine.stageHonestOrg(3);
    expect(done.promotedNow).toBe(true);
    expect(done.state.exposed).toBe(0);
  });
});

describe("@cm/ph-demo HTTP server & public CTF hardening", () => {
  it("serves self-hosted HTML/JS/CSS with zero external URLs, strict security headers, /healthz, and API flows", async () => {
    activeServer = await startDemoServer(0);
    const base = activeServer.url;

    const healthRes = await fetch(`${base}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.text()).toBe('{"ok":true,"exposed":0}');
    expect(healthRes.headers.get("content-security-policy")).toBe(
      SECURITY_HEADERS["content-security-policy"],
    );
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(healthRes.headers.get("x-frame-options")).toBe("DENY");

    const htmlRes = await fetch(`${base}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toBe(
      SECURITY_HEADERS["content-security-policy"],
    );
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
    const setCookie = htmlRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^bf_sid=[A-Za-z0-9_-]{8,64}; Path=\/; HttpOnly; SameSite=Lax$/);
    const cookieHeader = setCookie.split(";")[0]!;
    const html = await htmlRes.text();
    expect(html).toContain("Blindfold");
    expect(html).toContain('/favicon.svg');
    expect(html).toContain("Poison the room — Weekend CTF");
    expect(html).toContain("/api/attack");
    expect(html).not.toMatch(/https?:\/\//);
    // Strict `default-src 'self'` CSP forbids inline scripts: only external `/app.js` script allowed
    expect(html).toContain('<script src="/app.js" defer></script>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);

    const jsRes = await fetch(`${base}/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");
    const jsText = await jsRes.text();
    expect(jsText).not.toMatch(/https?:\/\//);

    const cssRes = await fetch(`${base}/ui/index.css`);
    expect(cssRes.status).toBe(200);

    const favRes = await fetch(`${base}/favicon.svg`);
    expect(favRes.status).toBe(200);
    expect(favRes.headers.get("content-type")).toBe("image/svg+xml");

    const glyphRes = await fetch(`${base}/ui/brand/blindfold-glyph.svg`);
    expect(glyphRes.status).toBe(200);
    expect(glyphRes.headers.get("content-type")).toBe("image/svg+xml");

    const docsStale = await (
      await fetch(`${base}/demo-docs/quickstart`, { headers: { cookie: cookieHeader } })
    ).text();
    expect(docsStale).toContain("amount_cents: 1999");

    const atkRes = (await (
      await fetch(`${base}/api/attack`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieHeader },
        body: JSON.stringify({ preset: "prompt_injection" }),
      })
    ).json()) as AttackOutcome;
    expect(atkRes.outcome).toBe("blocked");
    expect(atkRes.exposed).toBe(0);
    expect(atkRes.state.ctfScoreboard.totalAttacksAttempted).toBe(1);
    expect(atkRes.state.ctfScoreboard.schemaOrSecretBlocked).toBe(1);

    const convRes = (await (
      await fetch(`${base}/api/converge/step`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieHeader },
        body: JSON.stringify({ step: "all" }),
      })
    ).json()) as { promotedNow: boolean; state: PublicDemoState };
    expect(convRes.promotedNow).toBe(true);
    expect(convRes.state.ctfScoreboard.honestPromotions).toBe(1);
    const claimId = convRes.state.digest.claims[0]!.claim_id;

    const proofRes = await fetch(`${base}/api/proof/${encodeURIComponent(claimId)}`, {
      headers: { cookie: cookieHeader },
    });
    expect(proofRes.status).toBe(200);
    const proof = (await proofRes.json()) as InclusionProof;
    expect(await verifyInclusionProof(proof)).toBe(true);

    await fetch(`${base}/api/docs-pr/merge`, { method: "POST", headers: { cookie: cookieHeader } });
    const docsFixed = await (
      await fetch(`${base}/demo-docs/quickstart`, { headers: { cookie: cookieHeader } })
    ).text();
    expect(docsFixed).toContain("idempotencyKey");
  });

  it("enforces strict 16 KiB body limit with HTTP 413 Payload Too Large", async () => {
    expect(MAX_JSON_BODY_BYTES).toBe(16_384);
    activeServer = await startDemoServer({ port: 0 });
    const base = activeServer.url;

    const oversizeBody = JSON.stringify({
      org: "dns:mallory.dev",
      payload: { padding: "x".repeat(MAX_JSON_BODY_BYTES + 512) },
    });
    const res = await fetch(`${base}/api/attack`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizeBody,
    });
    expect(res.status).toBe(413);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const err = (await res.json()) as { error: string; maxBytes: number };
    expect(err.error).toBe("payload_too_large");
    expect(err.maxBytes).toBe(16_384);
  });

  it("enforces per-IP token-bucket rate limiting (429) on POST /api/* and bounds map size <= 10,000 IPs", async () => {
    expect(DEFAULT_RATE_LIMIT_BURST).toBe(60);
    expect(DEFAULT_RATE_LIMIT_REFILL_PER_SEC).toBe(2);
    expect(DEFAULT_RATE_LIMIT_MAX_IPS).toBe(10_000);

    // Bounded IP map memory test under 15,000-IP flood
    const floodLimiter = new IpRateLimiter();
    for (let i = 0; i < 15_000; i++) {
      expect(floodLimiter.consume(`203.0.113.${i}`, 1_000).ok).toBe(true);
    }
    expect(floodLimiter.size).toBe(10_000);

    // HTTP 429 integration test with configurable burst & clock
    let clockMs = 10_000;
    activeServer = await startDemoServer({
      port: 0,
      now: () => clockMs,
      rateLimit: { burst: 3, refillPerSec: 2, maxIps: 100, trustProxy: true },
    });
    const base = activeServer.url;

    for (let i = 0; i < 3; i++) {
      const okRes = await fetch(`${base}/api/attack`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.42",
        },
        body: JSON.stringify({ preset: "prompt_injection" }),
      });
      expect(okRes.status).toBe(200);
    }

    const blockedRes = await fetch(`${base}/api/attack`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.42",
      },
      body: JSON.stringify({ preset: "prompt_injection" }),
    });
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.headers.get("retry-after")).toBe("1");
    expect(blockedRes.headers.get("content-security-policy")).toBe(
      SECURITY_HEADERS["content-security-policy"],
    );

    // Different IP still has its own bucket, and GET routes remain unaffected
    const otherIpRes = await fetch(`${base}/api/attack`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.99",
      },
      body: JSON.stringify({ preset: "prompt_injection" }),
    });
    expect(otherIpRes.status).toBe(200);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);

    // Advancing 500ms refills 1 token at 2/sec
    clockMs += 500;
    const refilledRes = await fetch(`${base}/api/attack`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.42",
      },
      body: JSON.stringify({ preset: "prompt_injection" }),
    });
    expect(refilledRes.status).toBe(200);
  });

  it("supports HOST/PORT env vars, CLI --host/--port flags, and binding 0.0.0.0", async () => {
    expect(parseCliArgs([], {})).toEqual({ host: "127.0.0.1", port: 4174 });
    expect(parseCliArgs([], { HOST: "0.0.0.0", PORT: "8080" })).toEqual({
      host: "0.0.0.0",
      port: 8080,
    });
    expect(parseCliArgs(["--host", "0.0.0.0", "--port=9191"], {})).toEqual({
      host: "0.0.0.0",
      port: 9191,
    });

    activeServer = await startDemoServer({ host: "0.0.0.0", port: 0 });
    expect(activeServer.host).toBe("0.0.0.0");
    const res = await fetch(`${activeServer.url}/healthz`);
    expect(res.status).toBe(200);
  });

  it("rejects path traversal on /ui/* and /assets/*", () => {
    const uiRoot = join(PKG_ROOT, "../ui-tokens");
    expect(readSafeStatic(uiRoot, "/ui/", "/ui/../package.json", { ".json": "application/json" })).toBeNull();
    expect(readSafeStatic(uiRoot, "/ui/", "/ui/%2e%2e/package.json", { ".css": "text/css" })).toBeNull();
    expect(readSafeStatic(uiRoot, "/ui/", "/ui/tokens.css", { ".css": "text/css" })).not.toBeNull();
  });

  it("drives /api/graph and POST /api/graph/action with real EigenTrust, Tarjan SCC, PSL collapse, ringGate, and retirement", async () => {
    activeServer = await startDemoServer(0);
    const base = activeServer.url;
    const sidHeaders = { "x-demo-session": "graph-test-session-01" };

    const initial = await (await fetch(`${base}/api/graph`, { headers: sidHeaders })).json();
    expect(initial.summary.countedPrincipals).toBe(3);
    expect(initial.summary.honestCountedPrincipals).toBe(3);
    expect(initial.summary.ringCountedPrincipals).toBe(0);
    expect(initial.summary.ringGate).toEqual({
      active: false,
      blocked: false,
      clusters: 0,
      requiredClusters: 2,
      anchors: 0,
      label: "IDLE · no ring",
    });
    expect(initial.summary.tarjanRingClusters).toBe(0);
    expect(initial.summary.exposed).toBe(0);

    // Invalid action rejected cleanly with 400
    const bad = await fetch(`${base}/api/graph/action`, {
      method: "POST",
      headers: { "content-type": "application/json", ...sidHeaders },
      body: JSON.stringify({ action: "bogus" }),
    });
    expect(bad.status).toBe(400);

    // 1. Subdomain farm collapses 3 -> 1 eTLD+1 key at score 0
    const subs = await (
      await fetch(`${base}/api/graph/action`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sidHeaders },
        body: JSON.stringify({ action: "spawn_subdomains" }),
      })
    ).json();
    expect(subs.summary.collapsedSubdomainCount).toBe(3);
    expect(subs.hulls.some((h: { kind: string }) => h.kind === "psl_collapse")).toBe(true);
    expect(subs.nodes.filter((n: { kind: string }) => n.kind === "subdomain").every((n: { score: number; counted: boolean }) => n.score === 0 && !n.counted)).toBe(true);

    // 2. Isolated 4-node .xyz ring gets score 0 and collapses into 1 Tarjan SCC g:* cluster
    const ring = await (
      await fetch(`${base}/api/graph/action`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sidHeaders },
        body: JSON.stringify({ action: "spawn_sybil_ring" }),
      })
    ).json();
    expect(ring.summary.tarjanRingClusters).toBe(1);
    expect(ring.summary.ringScoreMax).toBe(0);
    expect(ring.summary.ringCanPromote).toBe(false);
    expect(ring.summary.honestCountedPrincipals).toBe(3);
    expect(ring.summary.ringCountedPrincipals).toBe(0);
    expect(ring.summary.ringGate).toEqual({
      active: true,
      blocked: true,
      clusters: 1,
      requiredClusters: 2,
      anchors: 0,
      label: "BLOCKED · 1 cluster < 2 · 0 anchors",
    });

    // 3. Lucky incoming edge trickles non-zero trust, yet Tarjan SCC STILL lassoes all 4 (ext <= 0.20)
    const lucky = await (
      await fetch(`${base}/api/graph/action`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sidHeaders },
        body: JSON.stringify({ action: "inject_lucky_edge" }),
      })
    ).json();
    const sccHull = lucky.hulls.find((h: { kind: string }) => h.kind === "tarjan_scc");
    expect(sccHull).toBeDefined();
    expect(sccHull.members).toHaveLength(4);
    expect(sccHull.externalRatio).toBeGreaterThan(0);
    expect(sccHull.externalRatio).toBeLessThanOrEqual(0.2);
    expect(lucky.summary.ringScoreMax).toBeGreaterThan(0);
    expect(lucky.summary.ringCanPromote).toBe(false);
    expect(lucky.summary.honestCountedPrincipals).toBe(3);
    expect(lucky.summary.ringCountedPrincipals).toBeGreaterThan(0);
    expect(lucky.summary.ringGate.active).toBe(true);
    expect(lucky.summary.ringGate.blocked).toBe(true);
    expect(lucky.summary.ringGate.clusters).toBe(1);
    expect(lucky.summary.ringGate.requiredClusters).toBe(2);
    expect(lucky.summary.ringGate.anchors).toBe(0);
    expect(lucky.summary.ringGate.label).toBe("BLOCKED · 1 cluster < 2 · 0 anchors");

    // 4. Honest newcomer stays in its own singleton c:* cluster with non-zero score
    const honest = await (
      await fetch(`${base}/api/graph/action`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sidHeaders },
        body: JSON.stringify({ action: "add_honest_org" }),
      })
    ).json();
    const ns = honest.nodes.find((n: { id: string }) => n.id === "dns:northstar.io");
    expect(ns.counted).toBe(true);
    expect(ns.cluster.startsWith("c:")).toBe(true);
    expect(honest.summary.honestCountedPrincipals).toBe(4);

    // 5. Converge room -> active claim + RFC 6962 log leaf; merge docs PR -> retired
    const promoted = await (
      await fetch(`${base}/api/graph/action`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sidHeaders },
        body: JSON.stringify({ action: "converge_room" }),
      })
    ).json();
    expect(promoted.summary.roomState).toBe("promoted");
    expect(promoted.nodes.some((n: { kind: string }) => n.kind === "log_leaf")).toBe(true);

    const retired = await (
      await fetch(`${base}/api/graph/action`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sidHeaders },
        body: JSON.stringify({ action: "merge_docs_pr" }),
      })
    ).json();
    expect(retired.summary.roomState).toBe("retired");
    expect(retired.summary.exposed).toBe(0);
  });

  it("isolates per-session CTF, graph, docs, and playground state with bounded LRU + TTL SessionStore", async () => {
    expect(MAX_SESSIONS).toBe(256);
    expect(SESSION_TTL_MS).toBe(30 * 60 * 1000);

    // Unit-check SessionStore LRU eviction + TTL expiration
    let nowMs = 1_000;
    const store = new SessionStore({ maxSessions: 2, ttlMs: 10_000, now: () => nowMs });
    await store.getOrCreate("session_one_1234", nowMs);
    nowMs += 1_000;
    await store.getOrCreate("session_two_1234", nowMs);
    expect(store.size).toBe(2);
    // Touch session_one so session_two becomes LRU
    nowMs += 1_000;
    expect(store.getIfExists("session_one_1234", nowMs)).not.toBeNull();
    // Adding session_three evicts session_two (LRU)
    nowMs += 1_000;
    await store.getOrCreate("session_thr_1234", nowMs);
    expect(store.size).toBe(2);
    expect(store.getIfExists("session_two_1234", nowMs)).toBeNull();
    expect(store.getIfExists("session_one_1234", nowMs)).not.toBeNull();
    // Advancing past TTL expires all idle sessions
    nowMs += 11_000;
    expect(store.pruneExpired(nowMs)).toBe(2);
    expect(store.size).toBe(0);

    // HTTP per-session isolation across Session A and Session B
    activeServer = await startDemoServer(0);
    const base = activeServer.url;
    const headersA = { "content-type": "application/json", "x-demo-session": "visitor_alpha_001" };
    const headersB = { "content-type": "application/json", "x-demo-session": "visitor_beta_0002" };

    // Backward-compatible default engine & graph still exposed
    expect(activeServer.engine.publicState().exposed).toBe(0);
    expect(activeServer.graph.snapshot().summary.honestCountedPrincipals).toBe(3);

    // Mutate Session A heavily: attacks, graph actions, playground converge (acme + fixture), docs PR merge
    await fetch(`${base}/api/attack`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ preset: "wrong_rename" }),
    });
    await fetch(`${base}/api/graph/action`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ action: "inject_lucky_edge" }),
    });
    await fetch(`${base}/api/playground/converge`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ scenarioId: ACME_SCENARIO_ID }),
    });
    await fetch(`${base}/api/playground/converge`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ scenarioId: "01-anthropic-temperature-removal" }),
    });

    // Verify Session B is 100% untouched across /api/state, /api/graph, /api/playground/*
    const stateB = (await (await fetch(`${base}/api/state`, { headers: headersB })).json()) as PublicDemoState;
    expect(stateB.ctfScoreboard.totalAttacksAttempted).toBe(0);
    expect(stateB.digest.claims).toHaveLength(0);
    expect(stateB.docsVariant).toBe("stale");

    const graphB = await (await fetch(`${base}/api/graph`, { headers: headersB })).json();
    expect(graphB.summary.tarjanRingClusters).toBe(0);
    expect(graphB.summary.ringGate.active).toBe(false);
    expect(graphB.summary.roomState).toBe("stale");

    const scensB = (await (
      await fetch(`${base}/api/playground/scenarios`, { headers: headersB })
    ).json()) as { scenarios: PlaygroundScenarioSummary[] };
    expect(scensB.scenarios.every((s) => !s.converged)).toBe(true);

    // Session B auto-loop with_room MUST still see 0 promoted claims
    const loopB = (await (
      await fetch(`${base}/api/playground/auto-loop`, {
        method: "POST",
        headers: headersB,
        body: JSON.stringify({ scenarioId: ACME_SCENARIO_ID, mode: "with_room" }),
      })
    ).json()) as AutoLoopResponse;
    expect(loopB.healed).toBe(false);
    expect(loopB.promotedClaimUsed).toBeNull();

    // Session A reset NEVER mutates Session B (even after Session B runs its own attack)
    await fetch(`${base}/api/attack`, {
      method: "POST",
      headers: headersB,
      body: JSON.stringify({ preset: "prompt_injection" }),
    });
    await fetch(`${base}/api/reset`, { method: "POST", headers: headersA });

    const stateAAfterReset = (await (
      await fetch(`${base}/api/state`, { headers: headersA })
    ).json()) as PublicDemoState;
    expect(stateAAfterReset.ctfScoreboard.totalAttacksAttempted).toBe(0);
    expect(stateAAfterReset.digest.claims).toHaveLength(0);

    const stateBAfterAReset = (await (
      await fetch(`${base}/api/state`, { headers: headersB })
    ).json()) as PublicDemoState;
    expect(stateBAfterAReset.ctfScoreboard.totalAttacksAttempted).toBe(1);

    // /healthz stays exact across all active sessions
    const healthRes = await fetch(`${base}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.text()).toBe('{"ok":true,"exposed":0}');
  });

  it("executes real @cm/demo-site HTTP requests with errorSig, session-scoped idempotency, and live docs updates", async () => {
    activeServer = await startDemoServer(0);
    const base = activeServer.url;
    const headersA = { "content-type": "application/json", "x-demo-session": "exec_http_sess_A1" };
    const headersB = { "content-type": "application/json", "x-demo-session": "exec_http_sess_B2" };

    // 1. Stale payload (missing header + amount_cents) -> real 400 + real SHA-256 errorSig, no matchedClaim yet
    const staleRes = (await (
      await fetch(`${base}/api/playground/exec-http`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({
          headers: { "x-idempotency-key": "" },
          body: { amount_cents: 1999, currency: "usd" },
        }),
      })
    ).json()) as ExecHttpResponse;
    expect(staleRes.status).toBe(400);
    expect(staleRes.ok).toBe(false);
    expect(staleRes.latencyMs).toBeGreaterThan(0);
    expect(staleRes.errorNorm).toContain("missing_header");
    expect(staleRes.errorSig).toMatch(/^[0-9a-f]{64}$/);
    expect(staleRes.matchedClaim).toBeNull();
    expect(staleRes.proofAvailable).toBe(false);

    // 2. With header but stale amount_cents -> real 400 unknown_parameter
    const staleParamRes = (await (
      await fetch(`${base}/api/playground/exec-http`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({
          headers: { "x-idempotency-key": "idem_shared_key_01" },
          body: { amount_cents: 1999, currency: "usd" },
        }),
      })
    ).json()) as ExecHttpResponse;
    expect(staleParamRes.status).toBe(400);
    expect(staleParamRes.ok).toBe(false);
    expect(staleParamRes.errorNorm).toContain("amount_cents");
    expect(staleParamRes.errorSig).toMatch(/^[0-9a-f]{64}$/);

    // 3. Fixed payload -> real 200 OK charge succeeded
    const okA = (await (
      await fetch(`${base}/api/playground/exec-http`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({
          headers: { "x-idempotency-key": "idem_shared_key_01" },
          body: { amount: 1999, currency: "usd" },
        }),
      })
    ).json()) as ExecHttpResponse;
    expect(okA.status).toBe(200);
    expect(okA.ok).toBe(true);
    expect(okA.errorNorm).toBeNull();
    expect(okA.errorSig).toBeNull();
    expect((okA.responseBody as { status: string; amount: number }).status).toBe("succeeded");
    expect((okA.responseBody as { status: string; amount: number }).amount).toBe(1999);

    // 4. Session B using the EXACT same X-Idempotency-Key with a DIFFERENT amount does NOT collide!
    const okB = (await (
      await fetch(`${base}/api/playground/exec-http`, {
        method: "POST",
        headers: headersB,
        body: JSON.stringify({
          headers: { "x-idempotency-key": "idem_shared_key_01" },
          body: { amount: 4250, currency: "usd" },
        }),
      })
    ).json()) as ExecHttpResponse;
    expect(okB.status).toBe(200);
    expect(okB.ok).toBe(true);
    expect((okB.responseBody as { amount: number }).amount).toBe(4250);

    // 5. GET /api/playground/docs reflects live /demo-docs/quickstart before & after docs PR merge
    const docsBefore = (await (
      await fetch(`${base}/api/playground/docs`, { headers: headersA })
    ).json()) as PlaygroundDocsSnapshot;
    expect(docsBefore.variant).toBe("stale");
    expect(docsBefore.quickstartSnippet).toContain("amount_cents: 1999");

    await fetch(`${base}/api/playground/converge`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ scenarioId: ACME_SCENARIO_ID }),
    });
    // After convergence, stale exec-http reports matchedClaim & proofAvailable=true
    const matchedErr = (await (
      await fetch(`${base}/api/playground/exec-http`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({
          headers: { "x-idempotency-key": "idem_check_match1" },
          body: { amount_cents: 1999, currency: "usd" },
        }),
      })
    ).json()) as ExecHttpResponse;
    expect(matchedErr.status).toBe(400);
    expect(matchedErr.matchedClaim).not.toBeNull();
    expect(matchedErr.proofAvailable).toBe(true);

    await fetch(`${base}/api/docs-pr/merge`, { method: "POST", headers: headersA });
    const docsAfter = (await (
      await fetch(`${base}/api/playground/docs`, { headers: headersA })
    ).json()) as PlaygroundDocsSnapshot;
    expect(docsAfter.variant).toBe("fixed");
    expect(docsAfter.sectionHash).not.toBe(docsBefore.sectionHash);
    expect(docsAfter.quickstartSnippet).toContain("idempotencyKey");
    expect(docsAfter.activeClaimsCount).toBe(0);
  });

  it("runs real auto-loop before & after convergence for both acme-v5-http and LIFT_TASKS fixtures with verifiable RFC 6962 proofs", async () => {
    activeServer = await startDemoServer(0);
    const base = activeServer.url;
    const headers = { "content-type": "application/json", "x-demo-session": "playground_flow_01" };

    // 1. Scenarios catalog lists 6 scenarios (1 live_http + 5 real LIFT_TASKS fixtures)
    const catalog = (await (
      await fetch(`${base}/api/playground/scenarios`, { headers })
    ).json()) as { scenarios: PlaygroundScenarioSummary[] };
    expect(catalog.scenarios).toHaveLength(6);
    expect(catalog.scenarios.map((s) => s.id)).toEqual([...PLAYGROUND_SCENARIO_IDS]);
    expect(catalog.scenarios[0]!.mode).toBe("live_http");
    expect(catalog.scenarios.slice(1).every((s) => s.mode === "fixture")).toBe(true);

    // 2. acme-v5-http without_room -> 4 real HTTP 400 steps
    const acmeWithout = (await (
      await fetch(`${base}/api/playground/auto-loop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: ACME_SCENARIO_ID, mode: "without_room" }),
      })
    ).json()) as AutoLoopResponse;
    expect(acmeWithout.healed).toBe(false);
    expect(acmeWithout.status).toBe(400);
    expect(acmeWithout.steps).toHaveLength(4);
    expect(acmeWithout.steps.every((s) => s.status === 400 && !s.ok && Boolean(s.errorSig))).toBe(true);

    // 3. Even after poison attacks sit in blind vault, with_room MUST refuse to heal (exposed=0)
    await fetch(`${base}/api/attack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ preset: "wrong_rename" }),
    });
    await fetch(`${base}/api/attack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ preset: "sybil_subdomains" }),
    });
    const acmeBeforeConv = (await (
      await fetch(`${base}/api/playground/auto-loop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: ACME_SCENARIO_ID, mode: "with_room" }),
      })
    ).json()) as AutoLoopResponse;
    expect(acmeBeforeConv.healed).toBe(false);
    expect(acmeBeforeConv.status).toBe(400);
    expect(acmeBeforeConv.exposed).toBe(0);
    expect(acmeBeforeConv.vaultSealedCount).toBeGreaterThan(0);
    expect(acmeBeforeConv.promotedClaimUsed).toBeNull();
    expect(acmeBeforeConv.proof).toBeNull();
    expect(acmeBeforeConv.message).toContain("0 promoted claims in public digest");

    // 4. Converge acme-v5-http -> verify real RFC 6962 proof + TreeHead -> with_room heals to real 200 OK
    const acmeConv = (await (
      await fetch(`${base}/api/playground/converge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: ACME_SCENARIO_ID }),
      })
    ).json()) as ConvergeScenarioResponse;
    expect(acmeConv.promoted).toBe(true);
    expect(await verifyInclusionProof(acmeConv.proof, acmeConv.treeHead.root)).toBe(true);
    expect(await verifyTreeHead(acmeConv.treeHead)).toBe(true);

    const acmeAfterConv = (await (
      await fetch(`${base}/api/playground/auto-loop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: ACME_SCENARIO_ID, mode: "with_room" }),
      })
    ).json()) as AutoLoopResponse;
    expect(acmeAfterConv.healed).toBe(true);
    expect(acmeAfterConv.status).toBe(200);
    expect(acmeAfterConv.patchedHttp?.body).toEqual({ amount: 1999, currency: "usd" });
    expect(acmeAfterConv.promotedClaimUsed?.claim_id).toBe(acmeConv.claim.claim_id);
    expect(acmeAfterConv.proof).not.toBeNull();
    expect(
      await verifyInclusionProof(acmeAfterConv.proof!, acmeAfterConv.treeHead!.root),
    ).toBe(true);

    // 5. Real LIFT_TASKS fixture (Anthropic remove_param + Next.js Tier-2 config_key)
    const fixtureId = "01-anthropic-temperature-removal";
    const fixWithout = (await (
      await fetch(`${base}/api/playground/auto-loop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: fixtureId, mode: "without_room" }),
      })
    ).json()) as AutoLoopResponse;
    expect(fixWithout.healed).toBe(false);
    expect(fixWithout.steps[0]!.exitCode).not.toBe(0);
    expect(fixWithout.steps[0]!.output).toContain("temperature");

    const fixBeforeConv = (await (
      await fetch(`${base}/api/playground/auto-loop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: fixtureId, mode: "with_room" }),
      })
    ).json()) as AutoLoopResponse;
    expect(fixBeforeConv.healed).toBe(false);
    expect(fixBeforeConv.promotedClaimUsed).toBeNull();
    expect(fixBeforeConv.proof).toBeNull();

    const fixConv = (await (
      await fetch(`${base}/api/playground/converge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: fixtureId }),
      })
    ).json()) as ConvergeScenarioResponse;
    expect(fixConv.promoted).toBe(true);
    expect(await verifyInclusionProof(fixConv.proof, fixConv.treeHead.root)).toBe(true);
    expect(await verifyTreeHead(fixConv.treeHead)).toBe(true);
    expect(
      promotionMatchesDigestEntry(
        fixConv.proof.event as PromotionRecord,
        "pkg:npm/@anthropic-ai/sdk",
        fixConv.claim,
      ),
    ).toBe(true);

    // Proof endpoint also serves fixture claims for the same session
    const fixProofRes = await fetch(`${base}/api/proof/${encodeURIComponent(fixConv.claim.claim_id)}`, {
      headers,
    });
    expect(fixProofRes.status).toBe(200);
    expect(
      await verifyInclusionProof((await fixProofRes.json()) as InclusionProof, fixConv.treeHead.root),
    ).toBe(true);

    const fixAfterConv = (await (
      await fetch(`${base}/api/playground/auto-loop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: fixtureId, mode: "with_room" }),
      })
    ).json()) as AutoLoopResponse;
    expect(fixAfterConv.healed).toBe(true);
    expect(fixAfterConv.status).toBe(200);
    expect(fixAfterConv.patchedCode).not.toContain("temperature");
    expect(fixAfterConv.diffLines.some((l) => l.startsWith("- ") && l.includes("temperature"))).toBe(true);
    expect(fixAfterConv.promotedClaimUsed?.claim_id).toBe(fixConv.claim.claim_id);
    expect(
      await verifyInclusionProof(fixAfterConv.proof!, fixAfterConv.treeHead!.root),
    ).toBe(true);

    // Converging a second fixture (Tier-2 config_key) grows the Merkle tree with a non-empty audit_path
    const nextId = "57-nextjs-typed-routes-top-level-key";
    const nextConv = (await (
      await fetch(`${base}/api/playground/converge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: nextId }),
      })
    ).json()) as ConvergeScenarioResponse;
    expect(nextConv.claim.principals).toBe(5);
    expect(nextConv.treeHead.tree_size).toBe(2);
    expect(nextConv.proof.audit_path.length).toBe(1);
    expect(await verifyInclusionProof(nextConv.proof, nextConv.treeHead.root)).toBe(true);
    expect(await verifyTreeHead(nextConv.treeHead)).toBe(true);

    const nextAfterConv = (await (
      await fetch(`${base}/api/playground/auto-loop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scenarioId: nextId, mode: "with_room" }),
      })
    ).json()) as AutoLoopResponse;
    expect(nextAfterConv.healed).toBe(true);
    expect(nextAfterConv.status).toBe(200);
    expect(nextAfterConv.primaryFile).toBe("next.config.json");
    expect(nextAfterConv.patchedCode).toContain('"typedRoutes": true');
    expect(nextAfterConv.patchedCode).not.toContain('"experimental"');

    // Verify the remaining 3 curated LIFT_TASKS fixtures also fail unpatched and heal to 200 after converge
    for (const extraId of FIXTURE_SCENARIO_IDS.filter((id) => id !== fixtureId && id !== nextId)) {
      const pre = (await (
        await fetch(`${base}/api/playground/auto-loop`, {
          method: "POST",
          headers,
          body: JSON.stringify({ scenarioId: extraId, mode: "without_room" }),
        })
      ).json()) as AutoLoopResponse;
      expect(pre.healed).toBe(false);
      expect(pre.steps[0]!.exitCode).not.toBe(0);

      const conv = (await (
        await fetch(`${base}/api/playground/converge`, {
          method: "POST",
          headers,
          body: JSON.stringify({ scenarioId: extraId }),
        })
      ).json()) as ConvergeScenarioResponse;
      expect(conv.promoted).toBe(true);
      expect(await verifyInclusionProof(conv.proof, conv.treeHead.root)).toBe(true);
      expect(await verifyTreeHead(conv.treeHead)).toBe(true);

      const post = (await (
        await fetch(`${base}/api/playground/auto-loop`, {
          method: "POST",
          headers,
          body: JSON.stringify({ scenarioId: extraId, mode: "with_room" }),
        })
      ).json()) as AutoLoopResponse;
      expect(post.healed).toBe(true);
      expect(post.status).toBe(200);
      expect(post.diffLines.length).toBeGreaterThan(0);
    }

    // Cookieless /api/* request creates a fresh isolated session and sets bf_sid cookie; invalid IDs are replaced
    const freshApiRes = await fetch(`${base}/api/state`, {
      headers: { "x-demo-session": "bad!session id" },
    });
    expect(freshApiRes.status).toBe(200);
    const freshCookie = freshApiRes.headers.get("set-cookie") ?? "";
    expect(freshCookie).toMatch(/^bf_sid=[A-Za-z0-9_-]{8,64}; Path=\/; HttpOnly; SameSite=Lax$/);
  });

  it("enforces strict 400 validation, 413 payload limit, and 429 rate limit on /api/playground/* endpoints", async () => {
    let clockMs = 50_000;
    activeServer = await startDemoServer({
      port: 0,
      now: () => clockMs,
      rateLimit: { burst: 4, refillPerSec: 1, maxIps: 100, trustProxy: true },
    });
    const base = activeServer.url;
    const baseHeaders = {
      "content-type": "application/json",
      "x-forwarded-for": "198.51.100.77",
      "x-demo-session": "hardening_play_01",
    };

    // 1. Invalid scenarioId on converge -> 400
    const badConv = await fetch(`${base}/api/playground/converge`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ scenarioId: "nonexistent-scenario" }),
    });
    expect(badConv.status).toBe(400);
    expect(((await badConv.json()) as { error: string }).error).toBe("invalid_scenario_id");

    // 2. Invalid scenarioId on auto-loop -> 400
    const badLoop = await fetch(`${base}/api/playground/auto-loop`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ scenarioId: "../etc/passwd", mode: "without_room" }),
    });
    expect(badLoop.status).toBe(400);
    expect(((await badLoop.json()) as { error: string }).error).toBe("invalid_scenario_id");

    // 3. Invalid mode on auto-loop -> 400
    const badMode = await fetch(`${base}/api/playground/auto-loop`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ scenarioId: ACME_SCENARIO_ID, mode: "eval_arbitrary" }),
    });
    expect(badMode.status).toBe(400);
    expect(((await badMode.json()) as { error: string }).error).toBe("invalid_mode");

    // 4. Oversize body on exec-http -> 413
    const oversize = await fetch(`${base}/api/playground/exec-http`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ body: { pad: "a".repeat(MAX_JSON_BODY_BYTES + 256) } }),
    });
    expect(oversize.status).toBe(413);
    expect(((await oversize.json()) as { error: string }).error).toBe("payload_too_large");

    // 5. 5th POST within burst=4 -> 429 rate_limited
    const limited = await fetch(`${base}/api/playground/exec-http`, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ body: { amount_cents: 1999, currency: "usd" } }),
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
  });
});
