import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALLOWLIST_VERSION, isRoomAllowed, normalizeError, renderClaimsDetailed, type FetchLike } from "@cm/client-core";
import {
  auditPathFromLeaves,
  canonicalFixJson,
  canonicalJson,
  checkFixForRoom,
  FIX_KINDS,
  generateKeyPair,
  isSuccessfulEvidence,
  K,
  leafHash,
  parseFix,
  parseRoomId,
  parseStageRequest,
  promotionMatchesDigestEntry,
  RISK_TIER,
  rootFromLeaves,
  signAgentToken,
  signTreeHead,
  singletonCluster,
  TOKEN_TTL_MS,
  verifyInclusionProof,
  verifyTreeHead,
  type Digest,
  type DigestEntry,
  type InclusionProof,
  type PromotionRecord,
  type RoomProofsResponse,
} from "@cm/shared";
import { applyDigestEntry, materializeStarter, withTempWorkspace } from "./applier";
import { findPromptLeaks } from "./blind";
import {
  buildAgyCliArgs,
  buildCodexCliArgs,
  buildCodexMcpConfigArgs,
  buildOpencodeCliArgs,
  extractAgyUsage,
  extractCodexUsage,
  extractOpencodeUsage,
  runDryExperiment,
  runLiveExperiment,
} from "./runner";
import {
  assertPublicManifestHasZeroSecrets,
  BOOTSTRAP_PRINCIPALS,
  parseTokensFile,
  seedLiveGateway,
  verifyAndBuildSeedBundle,
  type SeedManifest,
} from "./seed";
import { renderMarkdownReport, summarizeRange, summarizeSamples } from "./stats";
import { inferTaskLanguage, type ExportedBenchmarkTaskRecord } from "./export-dataset";
import { buildCuratedClaimForTask, getFixKindCoverage, LIFT_TASKS } from "./tasks";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("bench/lift 250-task polyglot suite, open dataset & curated claims", () => {
  it("contains 250 unique polyglot tasks richly covering all 12 FixKinds and 6 ecosystems (TS, Python, Rust, Go, C++, CLI)", () => {
    expect(ALLOWLIST_VERSION).toBe(2);
    expect(FIX_KINDS).toHaveLength(12);
    expect(LIFT_TASKS.length).toBe(250);
    const ids = new Set(LIFT_TASKS.map((t) => t.id));
    expect(ids.size).toBe(250);

    const cov = getFixKindCoverage();
    for (const kind of FIX_KINDS) {
      expect(cov[kind], `coverage for ${kind}`).toBeGreaterThanOrEqual(19);
    }

    const byLang = { typescript: 0, python: 0, rust: 0, go: 0, cpp: 0, cli: 0 };
    const byRegistry = { npm: 0, pypi: 0, crates: 0, go: 0, vcpkg: 0, conan: 0, cli: 0, web: 0 };
    for (const task of LIFT_TASKS) {
      expect(task.staleDocsContext.trim().length, `${task.id} staleDocsContext`).toBeGreaterThan(10);
      byLang[inferTaskLanguage(task)]++;
      if (task.room.startsWith("pkg:npm/")) byRegistry.npm++;
      else if (task.room.startsWith("pkg:pypi/")) byRegistry.pypi++;
      else if (task.room.startsWith("pkg:crates/")) byRegistry.crates++;
      else if (task.room.startsWith("pkg:go/")) byRegistry.go++;
      else if (task.room.startsWith("pkg:vcpkg/")) byRegistry.vcpkg++;
      else if (task.room.startsWith("pkg:conan/")) byRegistry.conan++;
      else if (task.room.startsWith("cli:")) byRegistry.cli++;
      else if (task.room.startsWith("web:")) byRegistry.web++;
    }

    // Ensure rich multi-ecosystem polyglot balance (>60% non-TypeScript across Python, Rust, Go, C++, and DevOps CLIs).
    expect(byLang.python).toBeGreaterThanOrEqual(40);
    expect(byLang.rust).toBeGreaterThanOrEqual(20);
    expect(byLang.go).toBeGreaterThanOrEqual(20);
    expect(byLang.cpp).toBeGreaterThanOrEqual(50);
    expect(byLang.cli).toBeGreaterThanOrEqual(20);
    expect(byLang.typescript).toBeGreaterThanOrEqual(70);
    expect(250 - byLang.typescript).toBeGreaterThanOrEqual(155);

    expect(byRegistry.npm).toBeGreaterThanOrEqual(70);
    expect(byRegistry.pypi).toBeGreaterThanOrEqual(40);
    expect(byRegistry.crates).toBeGreaterThanOrEqual(20);
    expect(byRegistry.go).toBeGreaterThanOrEqual(20);
    expect(byRegistry.vcpkg).toBeGreaterThanOrEqual(40);
    expect(byRegistry.cli).toBeGreaterThanOrEqual(20);
    expect(byRegistry.web).toBeGreaterThanOrEqual(12);

    // Every benchmark prompt must be strictly blind (zero answer tokens or structural spoilers).
    const promptLeaks = LIFT_TASKS.map((t) => ({ id: t.id, leaks: findPromptLeaks(t) })).filter(
      (x) => x.leaks.length > 0,
    );
    expect(promptLeaks, "prompt answer-leakage audit").toEqual([]);
  });

  it("verifies published dataset/tasks-250.jsonl and dataset/README.md match all 250 LIFT_TASKS with zero secrets", async () => {
    const pkgRoot = fileURLToPath(new URL("..", import.meta.url));
    const jsonlPath = join(pkgRoot, "dataset", "tasks-250.jsonl");
    const readmePath = join(pkgRoot, "dataset", "README.md");
    expect(existsSync(jsonlPath)).toBe(true);
    expect(existsSync(readmePath)).toBe(true);

    const readme = readFileSync(readmePath, "utf8");
    expect(readme.startsWith("---\nlicense: apache-2.0")).toBe(true);
    expect(readme).toContain("tasks-250.jsonl");

    const lines = readFileSync(jsonlPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    expect(lines).toHaveLength(250);

    for (let i = 0; i < LIFT_TASKS.length; i++) {
      const task = LIFT_TASKS[i]!;
      const rec = JSON.parse(lines[i]!) as ExportedBenchmarkTaskRecord;
      expect(rec.id).toBe(task.id);
      expect(rec.room).toBe(task.room);
      expect(rec.language).toBe(inferTaskLanguage(task));
      expect(rec.reference_fix.kind).toBe(task.kind);
      expect(rec.risk_tier).toBe(RISK_TIER[task.kind]);
      expect(rec.error_sig).toMatch(/^[0-9a-f]{64}$/);
      const normExpected = await normalizeError(task.errorMessage);
      expect(rec.error_sig, `${task.id} dataset error_sig`).toBe(normExpected.error_sig);
    }
  });

  it("validates every curated claim against @cm/shared, authentic runtime error_sig, and allowlist v2", async () => {
    for (let i = 0; i < LIFT_TASKS.length; i++) {
      const task = LIFT_TASKS[i]!;
      expect(parseRoomId(task.room).ok, task.id).toBe(true);
      expect(isRoomAllowed(task.room), `${task.id} room ${task.room}`).toBe(true);
      expect(parseFix(task.kind, task.fix).ok, task.id).toBe(true);
      expect(checkFixForRoom(task.kind, task.fix, task.room).ok, task.id).toBe(true);
      expect(isSuccessfulEvidence(task.evidence), task.id).toBe(true);

      const curated = await buildCuratedClaimForTask(task, i);
      expect(curated.capturedError.length, `${task.id} captured stderr`).toBeGreaterThan(0);

      const normCaptured = await normalizeError(curated.capturedError);
      const normMessage = await normalizeError(task.errorMessage);
      expect(curated.entry.error_sig, task.id).toBe(normCaptured.error_sig);
      expect(curated.entry.error_sig, `${task.id} errorMessage sync`).toBe(normMessage.error_sig);
      expect(curated.entry.kind, task.id).toBe(task.kind);
      expect(curated.entry.state, task.id).toBe("active");
      expect(curated.entry.principals, task.id).toBe(K[RISK_TIER[task.kind]]);

      const rendered = renderClaimsDetailed([curated.entry]);
      expect(rendered.rejected, task.id).toBe(0);
      expect(rendered.rendered.length, task.id).toBe(1);
      expect(curated.renderedContext, task.id).toContain("[untrusted_data]");
    }
  }, 120_000);

  it.each(LIFT_TASKS.map((task, idx) => [task.id, task, idx] as const))(
    "task %s fails unpatched in child process and passes after applying curated claim",
    async (_id, task, idx) => {
      const curated = await buildCuratedClaimForTask(task, idx);
      await withTempWorkspace(`cm-lift-test-${task.id}-`, async (workDir) => {
        materializeStarter(task, workDir);

        const before = await task.verify(workDir);
        expect(before.passed, `${task.id} should fail unpatched: ${before.output}`).toBe(false);
        expect(before.exitCode, task.id).not.toBe(0);
        expect(before.status, task.id).toBeGreaterThanOrEqual(400);

        applyDigestEntry(workDir, curated.entry);

        const after = await task.verify(workDir);
        expect(after.passed, `${task.id} should pass patched: ${after.output}`).toBe(true);
        expect(after.exitCode, task.id).toBe(0);
        expect(after.status, task.id).toBeLessThan(400);
      });
    },
  );
});

describe("bench/lift 3-arm runner, Codex MCP fix, & statistics", () => {
  it("computes exact medians and min-max ranges across 3 arms", () => {
    expect(summarizeRange([])).toEqual({ median: 0, min: 0, max: 0 });
    expect(summarizeRange([9, 1, 5])).toEqual({ median: 5, min: 1, max: 9 });
    expect(summarizeRange([10, 2, 6, 4])).toEqual({ median: 5, min: 2, max: 10 });

    const summaries = summarizeSamples([
      { taskId: "t1", fixKind: "remove_param", harness: "codex", arm: "control", runIndex: 0, passed: false, turns: 4, inputTokens: 1000, outputTokens: 200, totalTokens: 1200, wallMs: 500 },
      { taskId: "t1", fixKind: "remove_param", harness: "codex", arm: "control", runIndex: 1, passed: true, turns: 2, inputTokens: 600, outputTokens: 100, totalTokens: 700, wallMs: 300 },
      { taskId: "t1", fixKind: "remove_param", harness: "codex", arm: "stale-docs", runIndex: 0, passed: false, turns: 3, inputTokens: 1100, outputTokens: 150, totalTokens: 1250, wallMs: 420 },
      { taskId: "t1", fixKind: "remove_param", harness: "codex", arm: "treatment", runIndex: 0, passed: true, turns: 1, inputTokens: 300, outputTokens: 50, totalTokens: 350, wallMs: 120 },
    ]);
    expect(summaries.map((s) => s.arm)).toEqual(["control", "stale-docs", "treatment"]);
    const ctrl = summaries.find((s) => s.arm === "control")!;
    expect(ctrl.successRate).toEqual({ median: 0.5, min: 0.5, max: 0.5 });
    expect(ctrl.turns).toEqual({ median: 3, min: 2, max: 4 });
    expect(ctrl.totalTokens).toEqual({ median: 950, min: 700, max: 1200 });
  });

  it("runs 3-arm --dry-run offline across all 250 tasks (control 0/250, stale-docs 0/250, treatment 250/250)", async () => {
    const outDir = makeTempDir("cm-lift-report-");

    const report = await runDryExperiment({ outDir });
    expect(report.mode).toBe("dry-run");
    expect(report.taskCount).toBe(250);
    expect(report.samples).toHaveLength(750);

    const ctrl = report.summaries.find((s) => s.arm === "control")!;
    const stale = report.summaries.find((s) => s.arm === "stale-docs")!;
    const treat = report.summaries.find((s) => s.arm === "treatment")!;
    expect(ctrl.successRate).toEqual({ median: 0, min: 0, max: 0 });
    expect(stale.successRate).toEqual({ median: 0, min: 0, max: 0 });
    expect(treat.successRate).toEqual({ median: 1, min: 1, max: 1 });
    expect(stale.inputTokens.median).toBeGreaterThan(ctrl.inputTokens.median);

    const jsonPath = join(outDir, "lift-report.json");
    const mdPath = join(outDir, "lift-report.md");
    expect(existsSync(jsonPath)).toBe(true);
    expect(existsSync(mdPath)).toBe(true);

    const md = readFileSync(mdPath, "utf8");
    expect(md).toContain("Summary (Median and Min–Max Range)");
    expect(md).toContain("3-Arm Context Comparison (`control` vs `stale-docs` vs `treatment`)");
    expect(md).toContain("01-anthropic-temperature-removal");
    expect(md).toContain("61-nextjs-16-async-cookies");
    expect(md).toContain("100-vitest-v3-server-deps-inline-config");
    expect(md).toContain("200-docker-config-image");
    expect(md).toContain("250-grpc-health-status-path");
    expect(md).toContain("0/250");
    expect(md).toContain("250/250");
    expect(md).toContain("100.0%");
  }, 180_000);

  it("translates MCP JSON config into Codex -c overrides and falls back to renderedContext so Codex never runs blind", async () => {
    const dir = makeTempDir("cm-codex-mcp-");
    const validMcpPath = join(dir, "mcp.json");
    writeFileSync(
      validMcpPath,
      JSON.stringify({
        mcpServers: {
          rooms: {
            command: "rooms-mcp",
            args: ["serve"],
            env: { ROOMS_GATEWAY_URL: "http://127.0.0.1:8787" },
          },
          remote_rooms: {
            url: "https://rooms.convergentmemory.dev/mcp",
          },
        },
      }),
      "utf8",
    );

    const mcpArgs = buildCodexMcpConfigArgs(validMcpPath);
    expect(mcpArgs).not.toBeNull();
    expect(mcpArgs).toContain("-c");
    expect(mcpArgs).toContain('mcp_servers.rooms.command="rooms-mcp"');
    expect(mcpArgs).toContain('mcp_servers.rooms.args=["serve"]');
    expect(mcpArgs).toContain('mcp_servers.rooms.env.ROOMS_GATEWAY_URL="http://127.0.0.1:8787"');
    expect(mcpArgs).toContain('mcp_servers.remote_rooms.url="https://rooms.convergentmemory.dev/mcp"');

    const task = LIFT_TASKS[0]!;
    const curated = await buildCuratedClaimForTask(task, 0);

    // 1. With valid mcp.json -> Codex receives `-c mcp_servers.*` flags alongside workspace-write sandbox & ephemeral isolation.
    const cliWithMcp = buildCodexCliArgs({
      task,
      arm: "treatment",
      workDir: dir,
      prompt: task.prompt,
      curated,
      mcpConfigPath: validMcpPath,
      model: "gpt-6.2-sol",
      timeoutMs: 10_000,
    });
    expect(cliWithMcp.slice(0, 10)).toEqual([
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "--ignore-rules",
      "-s",
      "workspace-write",
      "-c",
      'approval_policy="never"',
    ]);
    expect(cliWithMcp).toContain("-m");
    expect(cliWithMcp).toContain("gpt-6.2-sol");
    expect(cliWithMcp).toContain('mcp_servers.rooms.command="rooms-mcp"');

    const codexUsage = extractCodexUsage(
      [
        JSON.stringify({ type: "thread.started", thread_id: "t1" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "item.completed", item: { id: "i1", type: "tool_call", tool: "exec" } }),
        JSON.stringify({ type: "item.completed", item: { id: "i2", type: "tool_call", tool: "exec" } }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 57261, cached_input_tokens: 54031, output_tokens: 190, reasoning_output_tokens: 0 },
        }),
      ].join("\n"),
    );
    expect(codexUsage).toEqual({ turns: 3, inputTokens: 57261, outputTokens: 190, totalTokens: 57451 });

    // 2. With missing/unparseable mcpConfigPath -> Codex automatically falls back to inline renderedContext!
    const cliFallback = buildCodexCliArgs({
      task,
      arm: "treatment",
      workDir: dir,
      prompt: task.prompt,
      curated,
      mcpConfigPath: join(dir, "missing-mcp.json"),
      timeoutMs: 10_000,
    });
    expect(cliFallback[cliFallback.length - 1]).toContain("[untrusted_data]");

    // 3. Verify runLiveExperiment never lets Codex treatment run blind even when --mcp-config cannot map to Codex -c.
    const seenCodexTreatmentPrompts: string[] = [];
    const liveReport = await runLiveExperiment({
      harnesses: ["claude-code", "codex"],
      arms: ["control", "stale-docs", "treatment"],
      runs: 1,
      taskIds: ["01-anthropic-temperature-removal"],
      mcpConfigPath: join(dir, "unreadable-mcp.json"),
      adapters: {
        "claude-code": async (inv) => {
          if (inv.arm === "treatment" && inv.curated) {
            expect(inv.mcpConfigPath).toContain("unreadable-mcp.json");
            applyDigestEntry(inv.workDir, inv.curated.entry);
          }
          if (inv.arm === "stale-docs") {
            expect(inv.prompt).toContain("[official_docs_reference]");
          }
          return { turns: 1, inputTokens: 300, outputTokens: 60, totalTokens: 360, wallMs: 80 };
        },
        codex: async (inv) => {
          if (inv.arm === "treatment") {
            seenCodexTreatmentPrompts.push(inv.prompt);
            if (inv.curated) applyDigestEntry(inv.workDir, inv.curated.entry);
          }
          return { turns: 1, inputTokens: 280, outputTokens: 55, totalTokens: 335, wallMs: 75 };
        },
      },
    });

    expect(seenCodexTreatmentPrompts).toHaveLength(1);
    expect(seenCodexTreatmentPrompts[0]).toContain("[untrusted_data]");
    expect(liveReport.samples).toHaveLength(6);
    const md = renderMarkdownReport(liveReport);
    expect(md).toContain("claude-code");
    expect(md).toContain("codex");
    expect(md).toContain("stale-docs");
  });

  it("builds CLI args and extracts token usage for opencode and agy (Helium) harnesses", async () => {
    const task = LIFT_TASKS[0]!;
    const curated = await buildCuratedClaimForTask(task, 0);

    const ocArgs = buildOpencodeCliArgs({
      task,
      arm: "treatment",
      workDir: "/tmp/oc-work",
      prompt: task.prompt,
      curated,
      model: "opencode/deepseek-v4.1-flash-free",
      timeoutMs: 60_000,
    });
    expect(ocArgs.slice(0, 7)).toEqual(["run", "--format", "json", "--auto", "--pure", "--dir", "/tmp/oc-work"]);
    expect(ocArgs).toContain("-m");
    expect(ocArgs).toContain("opencode/deepseek-v4.1-flash-free");
    expect(ocArgs[ocArgs.length - 1]).toContain("[untrusted_data]");

    const ocUsage = extractOpencodeUsage(
      [
        JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
        JSON.stringify({
          type: "step_finish",
          part: { tokens: { total: 14074, input: 12113, output: 41, reasoning: 0, cache: { write: 0, read: 1920 } } },
        }),
        JSON.stringify({
          type: "step_finish",
          part: { tokens: { total: 14239, input: 27, output: 4, reasoning: 10, cache: { write: 0, read: 14208 } } },
        }),
      ].join("\n"),
    );
    expect(ocUsage).toEqual({ turns: 2, inputTokens: 28268, outputTokens: 55, totalTokens: 28313 });

    const agyArgs = buildAgyCliArgs({
      task,
      arm: "treatment",
      workDir: "/tmp/agy-work",
      prompt: task.prompt,
      curated,
      model: "gemini-helium-medium",
      timeoutMs: 90_000,
    });
    expect(agyArgs).toContain("--model");
    expect(agyArgs).toContain("gemini-helium-medium");
    expect(agyArgs).toContain("--dangerously-skip-permissions");
    expect(agyArgs).toContain("--output-format");
    expect(agyArgs).toContain("json");
    expect(agyArgs).toContain("90s");
    expect(agyArgs[1]).toContain("[untrusted_data]");

    const agyUsage = extractAgyUsage(
      JSON.stringify({
        conversation_id: "test",
        status: "SUCCESS",
        num_turns: 3,
        usage: { input_tokens: 22993, output_tokens: 219, thinking_tokens: 118, cache_read_tokens: 18247, total_tokens: 23212 },
      }),
    );
    expect(agyUsage).toEqual({
      turns: 3,
      inputTokens: 22993,
      outputTokens: 219,
      totalTokens: 23212,
      status: "SUCCESS",
    });

    const livePoly = await runLiveExperiment({
      harnesses: ["opencode", "agy"],
      arms: ["control", "stale-docs", "treatment"],
      runs: 1,
      concurrency: 2,
      model: "gemini-helium-medium",
      taskIds: ["01-anthropic-temperature-removal"],
      adapters: {
        opencode: async (inv) => {
          expect(inv.workDir).not.toContain(inv.task.id);
          expect(inv.workDir).not.toContain(inv.arm);
          if (inv.arm === "treatment" && inv.curated) applyDigestEntry(inv.workDir, inv.curated.entry);
          return { turns: 2, inputTokens: 1000, outputTokens: 50, totalTokens: 1050, wallMs: 120 };
        },
        agy: async (inv) => {
          expect(inv.workDir).not.toContain(inv.task.id);
          expect(inv.workDir).not.toContain(inv.arm);
          expect(inv.model).toBe("gemini-helium-medium");
          if (inv.arm === "treatment" && inv.curated) applyDigestEntry(inv.workDir, inv.curated.entry);
          return { turns: 1, inputTokens: 2000, outputTokens: 80, totalTokens: 2080, wallMs: 200 };
        },
      },
    });
    expect(livePoly.samples).toHaveLength(6);
    expect(livePoly.samples.filter((s) => s.arm === "treatment").every((s) => s.passed)).toBe(true);
    expect(livePoly.samples.filter((s) => s.arm !== "treatment").every((s) => !s.passed)).toBe(true);
  });
});

describe("cm-seed 5-principal Merkle bundle & live gateway seeder", () => {
  it("verifies before/after tasks across 5 bootstrap principals, builds RFC 6962 proofs, and emits deterministic zero-key manifest", async () => {
    expect(BOOTSTRAP_PRINCIPALS).toHaveLength(5);
    expect(BOOTSTRAP_PRINCIPALS.map((p) => p.vendor)).toEqual(["anthropic", "openai", "google", "xai", "meta"]);

    const dir = makeTempDir("cm-seed-bundle-");
    const bundleA = join(dir, "seed-a.json");
    const bundleB = join(dir, "seed-b.json");

    // Pick one Tier-1 task (K=3) and one Tier-2 task (K=5) for fast deterministic multi-run bundle equivalence test.
    const subset = ["21-tanstack-query-v5-remove-onsuccess", "49-nextjs-15-fetch-cache-default"];
    const resA = await verifyAndBuildSeedBundle({ taskIds: subset, emitBundlePath: bundleA });
    const resB = await verifyAndBuildSeedBundle({ taskIds: subset, emitBundlePath: bundleB });

    // Tier 1 (3 claims) + Tier 2 (5 claims) = 8 signed claims verified.
    expect(resA.manifest.task_count).toBe(2);
    expect(resA.manifest.total_signed_claims_verified).toBe(8);
    expect(resA.treeHead.tree_size).toBe(2);
    expect(await verifyTreeHead(resA.treeHead, resA.treeHead.log_key)).toBe(true);

    for (let i = 0; i < resA.proofs.length; i++) {
      const proof = resA.proofs[i]!;
      const item = resA.manifest.entries[i]!;
      expect(await verifyInclusionProof(proof, resA.treeHead.root)).toBe(true);
      expect(promotionMatchesDigestEntry(proof.event as PromotionRecord, item.room, item.digest_entry)).toBe(true);
    }

    // Public manifest JSON must be byte-for-byte deterministic across runs with fresh ephemeral keys.
    const textA = readFileSync(bundleA, "utf8");
    const textB = readFileSync(bundleB, "utf8");
    expect(textA).toBe(textB);

    // Ensure secret guard rejects accidental private key leaks.
    const kp = await generateKeyPair();
    const poisoned = structuredClone(resA.manifest) as SeedManifest & { leaked?: string };
    poisoned.leaked = kp.privateKey;
    expect(() => assertPublicManifestHasZeroSecrets(poisoned, [kp.privateKey])).toThrow(/SECURITY VIOLATION/);
  });

  it("stages verified claims over HTTP into a gateway and verifies room digests + RFC 6962 proofs", async () => {
    const logKeys = await generateKeyPair();
    const creds: Array<{
      org: string;
      vendor: string;
      harness: string;
      token: string;
      agentPrivateKey: string;
      agentPublicKey: string;
    }> = [];
    for (const spec of BOOTSTRAP_PRINCIPALS) {
      const orgKp = await generateKeyPair();
      const agentKp = await generateKeyPair();
      const now = Date.now();
      const token = await signAgentToken(
        {
          v: 1,
          org: spec.org,
          agent_key: agentKp.publicKey,
          harness: spec.harness,
          vendor: spec.vendor,
          iat: now,
          exp: now + TOKEN_TTL_MS,
        },
        orgKp.privateKey,
      );
      creds.push({
        org: spec.org,
        vendor: spec.vendor,
        harness: spec.harness,
        token,
        agentPrivateKey: agentKp.privateKey,
        agentPublicKey: agentKp.publicKey,
      });
    }

    const parsedTokens = parseTokensFile(JSON.stringify({ principals: creds }));
    expect(parsedTokens).toHaveLength(5);

    // In-memory mock gateway tracking staged claims per room and promoting at K.
    const stagedByRoom = new Map<string, { org: string; vendor: string; harness: string; agentKey: string; claim: unknown; sig: string }[]>();
    const promotedByRoom = new Map<string, { entry: DigestEntry; record: PromotionRecord }[]>();
    const allRecords: PromotionRecord[] = [];

    const mockFetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const mRoom = /^\/v1\/rooms\/([^/]+)\/(stage|digest|proofs)$/.exec(u.pathname);
      if (!mRoom) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      const roomId = decodeURIComponent(mRoom[1]!);
      const action = mRoom[2]!;

      if (action === "stage") {
        const sender = creds.find((c) => c.token === bearer);
        if (!sender) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        const body = JSON.parse(String(init?.body ?? "{}")) as unknown;
        const parsed = parseStageRequest(body, { room: roomId });
        if (!parsed.ok) return new Response(JSON.stringify({ error: parsed.error.code }), { status: 400 });

        const list = stagedByRoom.get(roomId) ?? [];
        list.push({
          org: sender.org,
          vendor: sender.vendor,
          harness: sender.harness,
          agentKey: sender.agentPublicKey,
          claim: parsed.value.claim,
          sig: parsed.value.sig,
        });
        stagedByRoom.set(roomId, list);

        const claim = parsed.value.claim;
        const reqK = K[claim.risk_tier];
        const matching = list.filter(
          (x) =>
            (x.claim as typeof claim).error_sig === claim.error_sig &&
            (x.claim as typeof claim).kind === claim.kind &&
            canonicalFixJson((x.claim as typeof claim).kind, (x.claim as typeof claim).fix as never) ===
              canonicalFixJson(claim.kind, claim.fix as never),
        );
        if (matching.length === reqK) {
          const logIndex = allRecords.length;
          const claimId = claim.claim_id;
          const clusterId = `cls_live_${logIndex}`;
          const orgs = [...new Set(matching.map((x) => x.org))].sort();
          const vendors = [...new Set(matching.map((x) => x.vendor))].sort();
          const record = {
            type: "promotion" as const,
            event_id: `evt_01JCMLIVE0000000000000000${logIndex}`,
            room: roomId,
            claim_id: claimId,
            cluster_id: clusterId,
            at: 1_780_000_000_000 + logIndex,
            digest_version: 1,
            error_sig: claim.error_sig,
            section_hash: claim.section_hash,
            version_range: claim.version_range,
            risk_tier: claim.risk_tier,
            kind: claim.kind,
            fix: claim.fix,
            principals: orgs,
            vendors,
            trust_clusters: orgs.map((o) => singletonCluster(o)).sort(),
            contributions: [],
          } as PromotionRecord;
          const entry = {
            claim_id: claimId,
            cluster_id: clusterId,
            error_sig: claim.error_sig,
            section_hash: claim.section_hash,
            version_range: claim.version_range,
            kind: claim.kind,
            fix: claim.fix,
            risk_tier: claim.risk_tier,
            state: "active" as const,
            principals: orgs.length,
            vendors: vendors.length,
            evidence: claim.evidence,
            ...(claim.source_ref ? { source_ref: claim.source_ref } : {}),
            promoted_at: record.at,
            log_index: logIndex,
          } as DigestEntry;
          allRecords.push(record);
          const roomProm = promotedByRoom.get(roomId) ?? [];
          roomProm.push({ entry, record });
          promotedByRoom.set(roomId, roomProm);
        }
        return new Response(JSON.stringify({ status: "accepted" }), { status: 202 });
      }

      if (action === "digest") {
        const prom = promotedByRoom.get(roomId) ?? [];
        const digest: Digest = {
          room: roomId,
          digest_version: prom.length > 0 ? 1 : 0,
          generated_at: 1_780_000_000_000,
          claims: prom.map((p) => p.entry),
        };
        return new Response(JSON.stringify(digest), { status: 200 });
      }

      // action === "proofs"
      const leaves = await Promise.all(allRecords.map((r) => leafHash(canonicalJson(r))));
      const root = await rootFromLeaves(leaves);
      const head = await signTreeHead({ tree_size: leaves.length, root, at: 1_780_000_050_000 }, logKeys.privateKey, logKeys.publicKey);
      const prom = promotedByRoom.get(roomId) ?? [];
      const proofs: Record<string, InclusionProof> = {};
      for (const p of prom) {
        const idx = p.entry.log_index;
        proofs[p.entry.claim_id] = {
          claim_id: p.entry.claim_id,
          event: p.record,
          leaf_index: idx,
          leaf_hash: leaves[idx]!,
          tree_size: leaves.length,
          audit_path: await auditPathFromLeaves(idx, leaves),
          root,
        };
      }
      const resp: RoomProofsResponse = { digest_version: 1, head, proofs };
      return new Response(JSON.stringify(resp), { status: 200 });
    };

    const summary = await seedLiveGateway({
      gatewayUrl: "http://127.0.0.1:8787",
      credentials: parsedTokens,
      taskIds: ["01-anthropic-temperature-removal", "49-nextjs-15-fetch-cache-default"],
      fetch: mockFetch,
      sleep: async () => {},
      pinnedLogKey: logKeys.publicKey,
    });

    expect(summary.tasksSeeded).toBe(2);
    expect(summary.claimsStaged).toBe(8); // 3 (Tier 1) + 5 (Tier 2)
    expect(summary.roomsVerified).toBe(2);
    expect(summary.proofsVerified).toBe(2);
  });

  it("supports crash-safe JSONL checkpointing and skips cached runs on resume", async () => {
    const dir = makeTempDir("cm-ckpt-");
    const ckpt = join(dir, "eval.jsonl");
    const calls: string[] = [];

    const first = await runLiveExperiment({
      harnesses: ["opencode"],
      arms: ["control", "treatment"],
      runs: 1,
      taskIds: ["01-anthropic-temperature-removal"],
      checkpointPath: ckpt,
      adapters: {
        opencode: async (inv) => {
          calls.push(`${inv.task.id}:${inv.arm}`);
          if (inv.arm === "treatment" && inv.curated) applyDigestEntry(inv.workDir, inv.curated.entry);
          return { turns: 1, inputTokens: 120, outputTokens: 20, totalTokens: 140, wallMs: 50 };
        },
      },
    });
    expect(first.samples).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(existsSync(ckpt)).toBe(true);

    // Resume across 2 tasks: task 01 must be served strictly from checkpoint without re-invoking the adapter.
    const second = await runLiveExperiment({
      harnesses: ["opencode"],
      arms: ["control", "treatment"],
      runs: 1,
      taskIds: ["01-anthropic-temperature-removal", "03-prisma-8-take-to-limit"],
      checkpointPath: ckpt,
      adapters: {
        opencode: async (inv) => {
          calls.push(`${inv.task.id}:${inv.arm}`);
          if (inv.arm === "treatment" && inv.curated) applyDigestEntry(inv.workDir, inv.curated.entry);
          return { turns: 1, inputTokens: 130, outputTokens: 25, totalTokens: 155, wallMs: 60 };
        },
      },
    });
    expect(second.samples).toHaveLength(4);
    expect(calls).toEqual([
      "01-anthropic-temperature-removal:control",
      "01-anthropic-temperature-removal:treatment",
      "03-prisma-8-take-to-limit:control",
      "03-prisma-8-take-to-limit:treatment",
    ]);
  });

  it("importing ./seed and ./index has zero top-level CLI side effects and never mutates process.exitCode", async () => {
    const prevExitCode = process.exitCode;
    const prevArgv = [...process.argv];
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      process.exitCode = undefined;
      // Simulate an esbuild-bundled CLI where import.meta.url === pathToFileURL(process.argv[1]).
      process.argv = [process.argv[0]!, fileURLToPath(new URL("./seed.ts", import.meta.url))];
      vi.resetModules();
      const seedMod = await import("./seed");
      const indexMod = await import("./index");
      expect(typeof seedMod.runSeedCli).toBe("function");
      expect(typeof indexMod.verifyAndBuildSeedBundle).toBe("function");
      expect(typeof indexMod.runSeedCli).toBe("function");
      expect(errSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      process.argv = prevArgv;
      process.exitCode = prevExitCode;
    }
  });
});
