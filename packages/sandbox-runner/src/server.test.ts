import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIX_KINDS,
  parseSandboxVerdict,
  verdictPasses,
  type DreamSandboxProbeRequest,
  type FixByKind,
  type FixKind,
  type RoomSandboxProbeRequest,
} from "@cm/shared";
import { createSandboxServer, verifyBearerToken, type SandboxServerHandle } from "./server";
import { validateProbeRequest } from "./validate";

const SIG_A = "a".repeat(64);
const CLAIM_1 = "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CLAIM_2 = "clm_01ARZ3NDEKTSV4RRFFQ69G5FAW";

const SAMPLE_FIXES: { [K in FixKind]: { room: string; fix: FixByKind[K] } } = {
  rename_param: { room: "pkg:npm/@prisma/client", fix: { symbol: "prisma.user.findMany", from: "take", to: "limit" } },
  remove_param: { room: "pkg:npm/@anthropic-ai/sdk", fix: { symbol: "client.messages.create", param: "temperature" } },
  add_header: { room: "pkg:npm/stripe", fix: { symbol: "POST /v2/billing/meters", header: "stripe-version", value_kind: "api_version" } },
  rename_import: { room: "pkg:npm/@clerk/nextjs", fix: { module: "@clerk/nextjs/server", from: "authMiddleware", to: "clerkMiddleware" } },
  move_import: { room: "pkg:npm/@sentry/node", fix: { name: "setupExpressErrorHandler", from_module: "@sentry/node", to_module: "@sentry/node/express" } },
  rename_symbol: { room: "pkg:npm/langchain", fix: { from: "createReactAgent", to: "createAgent" } },
  change_default: { room: "cli:supabase", fix: { symbol: "supabase.db.push", option: "target", value: "local" } },
  min_version: { room: "pkg:npm/@google/genai", fix: { target: "dependency", name: "@google/genai", version: "3.0.0" } },
  config_key: { room: "cli:wrangler", fix: { file: "wrangler.toml", from: "node_compat", to: "compatibility_flags" } },
  make_async: { room: "pkg:npm/next", fix: { symbol: "cookies", await_call: true } },
  replace_chain: { room: "pkg:npm/zod", fix: { from_symbol: "z.string.email", to_symbol: "z.email" } },
  move_response_field: {
    room: "pkg:npm/openai",
    fix: { symbol: "client.responses.create", from_path: "choices.0.message.content", to_path: "output_text" },
  },
};

type Tier2FixKind = "change_default" | "min_version" | "config_key" | "make_async" | "replace_chain" | "move_response_field";

function makeDreamProbe<K extends FixKind>(kind: K, probeId = `dream_${kind}`): DreamSandboxProbeRequest {
  const sample = SAMPLE_FIXES[kind];
  return {
    probe_id: probeId,
    room: sample.room,
    claim_id: CLAIM_1,
    error_sig: SIG_A,
    kind,
    fix: sample.fix,
    version_range: ">=1.0.0 <2.0.0",
    derived_from: [CLAIM_1, CLAIM_2],
  };
}

function makeRoomProbe<K extends Tier2FixKind>(
  kind: K,
  probeId = `room_${kind}`,
): RoomSandboxProbeRequest {
  const sample = SAMPLE_FIXES[kind];
  return {
    probe_id: probeId,
    room: sample.room,
    cluster_id: `cls_${kind}`,
    error_sig: SIG_A,
    kind,
    fix: sample.fix,
    version_range: ">=3.0.0 <4.0.0",
    risk_tier: 2,
  };
}

const handles: SandboxServerHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("verifyBearerToken & validateProbeRequest", () => {
  it("performs constant-time bearer verification", () => {
    expect(verifyBearerToken("Bearer secret-123", "secret-123")).toBe(true);
    expect(verifyBearerToken("bearer secret-123", "secret-123")).toBe(true);
    expect(verifyBearerToken("Bearer secret-124", "secret-123")).toBe(false);
    expect(verifyBearerToken("Bearer short", "secret-123")).toBe(false);
    expect(verifyBearerToken("Basic secret-123", "secret-123")).toBe(false);
    expect(verifyBearerToken(undefined, "secret-123")).toBe(false);
    expect(verifyBearerToken("Bearer ", "secret-123")).toBe(false);
  });

  it("validates room tier-2 and dream probes and rejects invalid/tier-3/smuggled fixes", () => {
    expect(validateProbeRequest(makeRoomProbe("change_default")).ok).toBe(true);
    expect(validateProbeRequest(makeDreamProbe("remove_param")).ok).toBe(true);

    const tier3 = {
      ...makeDreamProbe("remove_param"),
      kind: "new_dependency",
      fix: { package: "evil" },
    };
    const r3 = validateProbeRequest(tier3);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error.code).toBe("tier3_rejected");

    const smuggled = {
      ...makeRoomProbe("min_version"),
      room: "pkg:npm/ai",
      fix: { target: "dependency", name: "evil-lookalike", version: "1.0.0" },
    };
    const rSmuggled = validateProbeRequest(smuggled);
    expect(rSmuggled.ok).toBe(false);
    if (!rSmuggled.ok) expect(rSmuggled.error.code).toBe("room_mismatch");

    const traversal = {
      ...makeRoomProbe("config_key"),
      fix: { file: "../etc/passwd", from: "a", to: "b" },
    };
    expect(validateProbeRequest(traversal).ok).toBe(false);

    const tier1AsRoom = {
      ...makeRoomProbe("change_default"),
      kind: "rename_param",
      fix: SAMPLE_FIXES.rename_param.fix,
    };
    expect(validateProbeRequest(tier1AsRoom).ok).toBe(false);
  });
});

describe("sandbox HTTP service", () => {
  it("fails closed with 503 on /healthz and /probe when SANDBOX_TOKEN is unset", async () => {
    const srv = createSandboxServer({ token: "" });
    handles.push(srv);
    const { url } = await srv.listen(0, "127.0.0.1");

    const health = await fetch(`${url}/healthz`);
    expect(health.status).toBe(503);
    expect(await health.json()).toEqual({ ok: false, error: "sandbox_unconfigured" });

    const probe = await fetch(`${url}/probe`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer anything" },
      body: JSON.stringify(makeRoomProbe("change_default")),
    });
    expect(probe.status).toBe(503);
  });

  it("enforces auth, method, route, size limit, and validation errors", async () => {
    const srv = createSandboxServer({ token: "test-token-xyz", maxRequestBytes: 2048 });
    handles.push(srv);
    const { url } = await srv.listen(0, "127.0.0.1");

    const health = await fetch(`${url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, runner: "cm-sandbox-runner-v1", cached: 0 });

    expect((await fetch(`${url}/healthz`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${url}/unknown`)).status).toBe(404);
    expect((await fetch(`${url}/probe`, { method: "GET" })).status).toBe(405);

    expect(
      (
        await fetch(`${url}/probe`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(makeRoomProbe("change_default")),
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await fetch(`${url}/probe`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer wrong" },
          body: JSON.stringify(makeRoomProbe("change_default")),
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await fetch(`${url}/probe`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test-token-xyz" },
          body: "{not json",
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await fetch(`${url}/probe`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test-token-xyz" },
          body: JSON.stringify({ pad: "x".repeat(3000) }),
        })
      ).status,
    ).toBe(413);
  });

  it("executes and verifies all 9 FixKinds in isolated subprocesses and returns @cm/shared-valid verdicts", async () => {
    const srv = createSandboxServer({ token: "tok-9-kinds" });
    handles.push(srv);
    const { url } = await srv.listen(0, "127.0.0.1");

    for (const kind of FIX_KINDS) {
      const req = makeDreamProbe(kind);
      const res = await fetch(`${url}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok-9-kinds" },
        body: JSON.stringify(req),
      });
      expect(res.status, kind).toBe(200);
      const raw = (await res.json()) as Record<string, unknown>;
      const verdict = parseSandboxVerdict(raw, req.probe_id);
      expect(verdict, kind).not.toBeNull();
      expect(verdictPasses(verdict), kind).toBe(true);
      expect(raw.before_exit_code).not.toBe(0);
      expect(raw.after_exit_code).toBe(0);
      expect(raw.cached).toBe(false);
    }

    for (const kind of ["change_default", "min_version", "config_key", "make_async", "replace_chain", "move_response_field"] as const) {
      const req = makeRoomProbe(kind);
      const res = await fetch(`${url}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok-9-kinds" },
        body: JSON.stringify(req),
      });
      expect(res.status, kind).toBe(200);
      const raw = (await res.json()) as Record<string, unknown>;
      const verdict = parseSandboxVerdict(raw, req.probe_id);
      expect(verdictPasses(verdict), kind).toBe(true);
    }
  });

  it("caches verdicts by probe_id with bounded LRU", async () => {
    const runProbe = vi.fn(async (req) => ({
      probe_id: req.probe_id,
      passed: true,
      before_status: 400,
      after_status: 200,
      before_exit_code: 2,
      after_exit_code: 0,
      runner: "cm-sandbox-runner-v1",
      duration_ms: 5,
    }));

    const srv = createSandboxServer({ token: "cache-tok", maxCacheEntries: 2, runProbe });
    handles.push(srv);
    const { url } = await srv.listen(0, "127.0.0.1");

    const reqA = makeRoomProbe("change_default", "probe_a");
    const first = (await (
      await fetch(`${url}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer cache-tok" },
        body: JSON.stringify(reqA),
      })
    ).json()) as Record<string, unknown>;
    expect(first.cached).toBe(false);
    expect(runProbe).toHaveBeenCalledTimes(1);

    const second = (await (
      await fetch(`${url}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer cache-tok" },
        body: JSON.stringify(reqA),
      })
    ).json()) as Record<string, unknown>;
    expect(second.cached).toBe(true);
    expect(runProbe).toHaveBeenCalledTimes(1);

    for (const id of ["probe_b", "probe_c"]) {
      await fetch(`${url}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer cache-tok" },
        body: JSON.stringify(makeRoomProbe("change_default", id)),
      });
    }
    expect(srv.cache.size).toBe(2);
    expect(srv.cache.has("probe_a")).toBe(false);
  });

  it("isolates subprocess env, enforces strict timeouts, and rejects non-reproducing or unfixed probes", async () => {
    const fixturesDir = mkdtempSync(join(tmpdir(), "cm-sandbox-fixtures-"));
    tempDirs.push(fixturesDir);

    // 1. Env isolation check: subprocess asserts SANDBOX_TOKEN and SECRET_TEST_KEY are stripped.
    process.env.CM_HOST_SECRET_SHOULD_NOT_LEAK = "super-secret";
    const envDir = join(fixturesDir, "probe_env_iso");
    mkdirSync(envDir, { recursive: true });
    writeFileSync(join(envDir, "state.txt"), "broken");
    writeFileSync(
      join(envDir, "verify.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'if (process.env.SANDBOX_TOKEN || process.env.CM_HOST_SECRET_SHOULD_NOT_LEAK) process.exit(99);',
        'const s = readFileSync("./state.txt", "utf8");',
        'if (s !== "fixed") { console.log(JSON.stringify({ status: 400 })); process.exit(2); }',
        'console.log(JSON.stringify({ status: 200 }));',
      ].join("\n"),
    );
    writeFileSync(
      join(envDir, "apply.mjs"),
      'import { writeFileSync } from "node:fs"; writeFileSync("./state.txt", "fixed");',
    );

    // 2. Non-reproducing probe (already returns 200 / exit 0 before fix -> must return passed: false).
    const noReproDir = join(fixturesDir, "probe_no_repro");
    mkdirSync(noReproDir, { recursive: true });
    writeFileSync(join(noReproDir, "verify.mjs"), 'console.log(JSON.stringify({ status: 200 }));');

    // 3. Timeout probe (exceeds 150ms -> killed and returns passed: false).
    const timeoutDir = join(fixturesDir, "probe_timeout");
    mkdirSync(timeoutDir, { recursive: true });
    writeFileSync(join(timeoutDir, "verify.mjs"), "setTimeout(() => {}, 5000);");

    const srv = createSandboxServer({ token: "iso-tok", timeoutMs: 150, fixturesDir });
    handles.push(srv);
    const { url } = await srv.listen(0, "127.0.0.1");

    try {
      const envRes = await (
        await fetch(`${url}/probe`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer iso-tok" },
          body: JSON.stringify(makeRoomProbe("change_default", "probe_env_iso")),
        })
      ).json();
      expect(verdictPasses(parseSandboxVerdict(envRes, "probe_env_iso"))).toBe(true);

      const noReproRes = (await (
        await fetch(`${url}/probe`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer iso-tok" },
          body: JSON.stringify(makeRoomProbe("change_default", "probe_no_repro")),
        })
      ).json()) as Record<string, unknown>;
      expect(noReproRes.passed).toBe(false);
      expect(verdictPasses(parseSandboxVerdict(noReproRes, "probe_no_repro"))).toBe(false);

      const timeoutRes = (await (
        await fetch(`${url}/probe`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer iso-tok" },
          body: JSON.stringify(makeRoomProbe("change_default", "probe_timeout")),
        })
      ).json()) as Record<string, unknown>;
      expect(timeoutRes.passed).toBe(false);
      expect(timeoutRes.before_exit_code).toBe(124);
      expect(timeoutRes.before_status).toBe(504);
    } finally {
      delete process.env.CM_HOST_SECRET_SHOULD_NOT_LEAK;
    }
  });
});
