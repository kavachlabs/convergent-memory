import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyDigestEntry, materializeStarter, withTempWorkspace } from "./applier";
import { renderMarkdownReport, summarizeSamples } from "./stats";
import { buildCuratedClaimForTask, LIFT_TASKS } from "./tasks";
import type { ArmName, CuratedTaskClaim, HarnessName, LiftReport, LiftTask, RunSample } from "./types";

export const DEFAULT_ARMS: readonly ArmName[] = ["control", "stale-docs", "treatment"];

export interface HarnessInvocation {
  task: LiftTask;
  arm: ArmName;
  workDir: string;
  prompt: string;
  curated?: CuratedTaskClaim;
  staleDocsContext?: string;
  mcpConfigPath?: string;
  model?: string;
  timeoutMs: number;
}

export interface HarnessRawResult {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  wallMs: number;
  error?: string;
}

export type HarnessAdapter = (inv: HarnessInvocation) => Promise<HarnessRawResult>;

/**
 * Convert a standard MCP JSON config file (`{ mcpServers: { ... } }`) into Codex CLI `-c`
 * configuration overrides (`-c mcp_servers.<name>.command=...`). Returns `null` if the file is
 * missing, invalid, or contains no servers that map to Codex `-c` flags, allowing the runner
 * to fall back cleanly to inline `renderedContext` so Codex treatment never runs blind.
 */
export function buildCodexMcpConfigArgs(mcpConfigPath: string | undefined): string[] | null {
  if (!mcpConfigPath || !existsSync(mcpConfigPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(mcpConfigPath, "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  const serversObj =
    typeof root.mcpServers === "object" && root.mcpServers !== null && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : typeof root.mcp_servers === "object" && root.mcp_servers !== null && !Array.isArray(root.mcp_servers)
        ? (root.mcp_servers as Record<string, unknown>)
        : null;
  if (!serversObj) return null;

  const args: string[] = [];
  for (const [rawName, rawCfg] of Object.entries(serversObj)) {
    if (!/^[A-Za-z0-9_-]+$/.test(rawName)) continue;
    if (typeof rawCfg !== "object" || rawCfg === null || Array.isArray(rawCfg)) continue;
    const cfg = rawCfg as Record<string, unknown>;
    if (typeof cfg.url === "string" && cfg.url.trim().length > 0) {
      args.push("-c", `mcp_servers.${rawName}.url=${JSON.stringify(cfg.url.trim())}`);
    } else if (typeof cfg.command === "string" && cfg.command.trim().length > 0) {
      args.push("-c", `mcp_servers.${rawName}.command=${JSON.stringify(cfg.command.trim())}`);
      if (Array.isArray(cfg.args) && cfg.args.every((a) => typeof a === "string")) {
        args.push("-c", `mcp_servers.${rawName}.args=${JSON.stringify(cfg.args)}`);
      }
      if (typeof cfg.env === "object" && cfg.env !== null && !Array.isArray(cfg.env)) {
        for (const [ek, ev] of Object.entries(cfg.env as Record<string, unknown>)) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ek) && typeof ev === "string") {
            args.push("-c", `mcp_servers.${rawName}.env.${ek}=${JSON.stringify(ev)}`);
          }
        }
      }
    }
  }
  return args.length > 0 ? args : null;
}

export function buildCodexCliArgs(inv: HarnessInvocation): string[] {
  const model = inv.model ?? process.env.CODEX_MODEL;
  const modelArgs = model ? ["-m", model] : [];
  const baseArgs = [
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
    ...modelArgs,
  ];
  if (inv.arm === "treatment") {
    const mcpArgs = buildCodexMcpConfigArgs(inv.mcpConfigPath);
    if (mcpArgs) {
      return [...baseArgs, ...mcpArgs, inv.prompt];
    }
    const promptWithContext =
      inv.curated && !inv.prompt.includes(inv.curated.renderedContext)
        ? `${inv.prompt}\n\n${inv.curated.renderedContext}`
        : inv.prompt;
    return [...baseArgs, promptWithContext];
  }
  return [...baseArgs, inv.prompt];
}

export function resolveOpencodeBin(): string {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  const candidate = join(homedir(), ".opencode", "bin", "opencode");
  return existsSync(candidate) ? candidate : "opencode";
}

export function resolveAgyBin(): string {
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  const candidates = [
    join(homedir(), ".gemini", "bin", "agy"),
    join(homedir(), ".antigravity", "antigravity", "bin", "agy"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "agy";
}

export function buildOpencodeCliArgs(inv: HarnessInvocation): string[] {
  const model = inv.model ?? process.env.OPENCODE_MODEL;
  const prompt =
    inv.arm === "treatment" && inv.curated && !inv.prompt.includes(inv.curated.renderedContext)
      ? `${inv.prompt}\n\n${inv.curated.renderedContext}`
      : inv.prompt;
  const args = ["run", "--format", "json", "--auto", "--pure", "--dir", inv.workDir];
  if (model) args.push("-m", model);
  args.push(prompt);
  return args;
}

export function buildAgyCliArgs(inv: HarnessInvocation): string[] {
  const model = inv.model ?? process.env.AGY_MODEL;
  const prompt =
    inv.arm === "treatment" && inv.curated && !inv.prompt.includes(inv.curated.renderedContext)
      ? `${inv.prompt}\n\n${inv.curated.renderedContext}`
      : inv.prompt;
  const timeoutSec = Math.max(1, Math.ceil(inv.timeoutMs / 1000));
  const args = [
    "-p",
    prompt,
    "--mode",
    "auto",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    "--output-format",
    "json",
    "--print-timeout",
    `${timeoutSec}s`,
  ];
  if (model) args.push("--model", model);
  return args;
}

/**
 * Extract usage, turn count, and optional error from `codex exec --json` JSONL output.
 * Codex emits `item.completed` events (each `tool_call` corresponds to an agent step) and
 * `turn.completed` events carrying cumulative `usage: { input_tokens, cached_input_tokens, output_tokens, ... }`.
 */
export function extractCodexUsage(stdout: string): {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  error?: string;
} {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let turnCompletedCount = 0;
  let toolCallCount = 0;
  let fallbackActionCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let sawTurnUsage = false;
  let errorMessage: string | undefined;

  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.type === "item.completed" && typeof obj.item === "object" && obj.item !== null) {
        const item = obj.item as Record<string, unknown>;
        if (item.type === "tool_call") {
          toolCallCount++;
        } else if (
          item.type === "command_execution" ||
          item.type === "file_change" ||
          item.type === "mcp_tool_call"
        ) {
          fallbackActionCount++;
        }
      } else if (obj.type === "turn.completed") {
        turnCompletedCount++;
        const usage =
          typeof obj.usage === "object" && obj.usage !== null ? (obj.usage as Record<string, unknown>) : null;
        if (usage) {
          sawTurnUsage = true;
          if (typeof usage.input_tokens === "number") inputTokens += usage.input_tokens;
          if (typeof usage.output_tokens === "number") outputTokens += usage.output_tokens;
        }
      } else if (obj.type === "turn.failed" || obj.type === "error") {
        const errObj =
          typeof obj.error === "object" && obj.error !== null ? (obj.error as Record<string, unknown>) : null;
        const msg =
          (errObj && typeof errObj.message === "string" ? errObj.message : undefined) ??
          (typeof obj.message === "string" ? obj.message : undefined);
        if (msg) errorMessage = msg;
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }

  if (!sawTurnUsage) {
    const fallback = extractUsage(stdout);
    return { ...fallback, ...(errorMessage ? { error: errorMessage } : {}) };
  }
  const steps = toolCallCount > 0 ? toolCallCount : fallbackActionCount;
  const turns = Math.max(1, steps + Math.max(1, turnCompletedCount));
  return {
    turns,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}

/**
 * Sum token usage and turn counts across OpenCode NDJSON `step_finish` events.
 * OpenCode reports `tokens.input`, `tokens.cache.{read,write}`, `tokens.output`, `tokens.reasoning`,
 * and `tokens.total` per agent step.
 */
export function extractOpencodeUsage(stdout: string): {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
} {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.type !== "step_finish") continue;
      turns++;
      const part =
        typeof obj.part === "object" && obj.part !== null ? (obj.part as Record<string, unknown>) : null;
      const tokens =
        part && typeof part.tokens === "object" && part.tokens !== null
          ? (part.tokens as Record<string, unknown>)
          : null;
      if (!tokens) continue;
      const rawIn = typeof tokens.input === "number" ? tokens.input : 0;
      const cache =
        typeof tokens.cache === "object" && tokens.cache !== null
          ? (tokens.cache as Record<string, unknown>)
          : null;
      const cacheRead = cache && typeof cache.read === "number" ? cache.read : 0;
      const cacheWrite = cache && typeof cache.write === "number" ? cache.write : 0;
      const rawOut = typeof tokens.output === "number" ? tokens.output : 0;
      const reasoning = typeof tokens.reasoning === "number" ? tokens.reasoning : 0;
      const stepIn = rawIn + cacheRead + cacheWrite;
      const stepOut = rawOut + reasoning;
      inputTokens += stepIn;
      outputTokens += stepOut;
      totalTokens += typeof tokens.total === "number" ? tokens.total : stepIn + stepOut;
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return { turns: Math.max(1, turns), inputTokens, outputTokens, totalTokens };
}

/**
 * Extract usage from `agy -p --output-format json` output:
 * `{"status":"SUCCESS","num_turns":1,"usage":{"input_tokens":...,"output_tokens":...,"total_tokens":...}}`.
 */
export function extractAgyUsage(stdout: string): {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  status?: string;
} {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]!) as Record<string, unknown>;
      if (typeof obj.usage !== "object" || obj.usage === null) continue;
      const usage = obj.usage as Record<string, unknown>;
      const turns = typeof obj.num_turns === "number" ? obj.num_turns : 1;
      const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
      const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
      const totalTokens =
        typeof usage.total_tokens === "number" ? usage.total_tokens : inputTokens + outputTokens;
      const status = typeof obj.status === "string" ? obj.status : undefined;
      return { turns, inputTokens, outputTokens, totalTokens, ...(status ? { status } : {}) };
    } catch {
      // Try earlier lines.
    }
  }
  return { turns: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function spawnHarnessCli(
  command: string,
  args: readonly string[],
  workDir: string,
  timeoutMs: number,
  extraEnv?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string; wallMs: number; timedOut: boolean }> {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 127,
        stdout,
        stderr: stderr + err.message,
        wallMs: Math.round(performance.now() - started),
        timedOut,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        wallMs: Math.round(performance.now() - started),
        timedOut,
      });
    });
  });
}

function extractUsage(stdout: string): { turns: number; inputTokens: number; outputTokens: number; totalTokens: number } {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]!) as Record<string, unknown>;
      const hasUsageFields =
        (typeof obj.usage === "object" && obj.usage !== null) ||
        typeof obj.num_turns === "number" ||
        typeof obj.turns === "number" ||
        typeof obj.input_tokens === "number" ||
        typeof obj.prompt_tokens === "number";
      if (!hasUsageFields) continue;
      const usage = (typeof obj.usage === "object" && obj.usage !== null ? obj.usage : obj) as Record<string, unknown>;
      const turns = typeof obj.num_turns === "number" ? obj.num_turns : typeof obj.turns === "number" ? obj.turns : 1;
      const rawInput =
        typeof usage.input_tokens === "number"
          ? usage.input_tokens
          : typeof usage.prompt_tokens === "number"
            ? usage.prompt_tokens
            : 0;
      const cacheCreation =
        typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0;
      const cacheRead = typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
      const inputTokens = rawInput + cacheCreation + cacheRead;
      const outputTokens =
        typeof usage.output_tokens === "number"
          ? usage.output_tokens
          : typeof usage.completion_tokens === "number"
            ? usage.completion_tokens
            : 0;
      const totalTokens =
        typeof usage.total_tokens === "number" ? usage.total_tokens : inputTokens + outputTokens;
      return { turns, inputTokens, outputTokens, totalTokens };
    } catch {
      // Try earlier lines.
    }
  }
  return { turns: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

export const defaultHarnessAdapters: Record<HarnessName, HarnessAdapter> = {
  async "claude-code"(inv) {
    const args = ["-p", inv.prompt, "--output-format", "json", "--permission-mode", "acceptEdits"];
    const model = inv.model ?? process.env.CLAUDE_MODEL;
    if (model) args.push("--model", model);
    if (inv.arm === "treatment" && inv.mcpConfigPath) {
      args.push("--mcp-config", inv.mcpConfigPath);
    }
    const res = await spawnHarnessCli(process.env.CLAUDE_BIN ?? "claude", args, inv.workDir, inv.timeoutMs);
    const usage = extractUsage(res.stdout);
    return {
      ...usage,
      wallMs: res.wallMs,
      ...(res.timedOut
        ? { error: "timeout" }
        : res.exitCode !== 0
          ? { error: res.stderr.slice(0, 200) || `exit ${res.exitCode}` }
          : {}),
    };
  },

  async codex(inv) {
    const args = buildCodexCliArgs(inv);
    const res = await spawnHarnessCli(process.env.CODEX_BIN ?? "codex", args, inv.workDir, inv.timeoutMs);
    const usage = extractCodexUsage(res.stdout);
    return {
      turns: usage.turns,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      wallMs: res.wallMs,
      ...(res.timedOut
        ? { error: "timeout" }
        : res.exitCode !== 0
          ? { error: (usage.error || res.stderr.trim() || res.stdout.trim()).slice(0, 200) || `exit ${res.exitCode}` }
          : usage.error
            ? { error: usage.error.slice(0, 200) }
            : {}),
    };
  },

  async opencode(inv) {
    const args = buildOpencodeCliArgs(inv);
    // Isolate per-invocation XDG data/state dirs so parallel opencode processes never contend on SQLite opencode.db.
    const ocXdg = mkdtempSync(join(tmpdir(), "cm-oc-xdg-"));
    try {
      const res = await spawnHarnessCli(resolveOpencodeBin(), args, inv.workDir, inv.timeoutMs, {
        XDG_DATA_HOME: ocXdg,
        XDG_STATE_HOME: ocXdg,
      });
      const usage = extractOpencodeUsage(res.stdout);
      return {
        ...usage,
        wallMs: res.wallMs,
        ...(res.timedOut
          ? { error: "timeout" }
          : res.exitCode !== 0
            ? { error: res.stderr.slice(0, 200) || `exit ${res.exitCode}` }
            : {}),
      };
    } finally {
      rmSync(ocXdg, { recursive: true, force: true });
    }
  },

  async agy(inv) {
    const args = buildAgyCliArgs(inv);
    const res = await spawnHarnessCli(resolveAgyBin(), args, inv.workDir, inv.timeoutMs + 5_000);
    const usage = extractAgyUsage(res.stdout);
    return {
      turns: usage.turns,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      wallMs: res.wallMs,
      ...(res.timedOut
        ? { error: "timeout" }
        : res.exitCode !== 0
          ? { error: res.stderr.slice(0, 200) || `exit ${res.exitCode}` }
          : usage.status && usage.status !== "SUCCESS"
            ? { error: `agy status: ${usage.status}` }
            : {}),
    };
  },
};

export interface DryRunOptions {
  taskIds?: readonly string[];
  arms?: readonly ArmName[];
  outDir?: string;
  concurrency?: number;
}

export function selectTasks(taskIds?: readonly string[]): LiftTask[] {
  if (!taskIds || taskIds.length === 0) return [...LIFT_TASKS];
  const wanted = new Set(taskIds);
  const selected = LIFT_TASKS.filter((t) => wanted.has(t.id));
  if (selected.length !== wanted.size) {
    const found = new Set(selected.map((t) => t.id));
    const missing = [...wanted].filter((id) => !found.has(id));
    throw new Error(`Unknown task id(s): ${missing.join(", ")}`);
  }
  return selected;
}

function renderStaleDocsBlock(staleDocsContext: string): string {
  return `[official_docs_reference]\n${staleDocsContext}`;
}

export function buildLivePrompt(
  task: LiftTask,
  arm: ArmName,
  harness: HarnessName,
  curated: CuratedTaskClaim,
  mcpConfigPath?: string,
): string {
  if (arm === "control") {
    return task.prompt;
  }
  if (arm === "stale-docs") {
    return `${task.prompt}\n\n${renderStaleDocsBlock(task.staleDocsContext)}`;
  }
  // arm === "treatment"
  if (!mcpConfigPath || harness === "opencode" || harness === "agy") {
    return `${task.prompt}\n\n${curated.renderedContext}`;
  }
  if (harness === "codex" && buildCodexMcpConfigArgs(mcpConfigPath) === null) {
    return `${task.prompt}\n\n${curated.renderedContext}`;
  }
  return task.prompt;
}

/**
 * Deterministic offline CI mode across 3 arms by default:
 * - `control`: unpatched starter code (0/60)
 * - `stale-docs`: official docs snippet before field errata catches up (0/60)
 * - `treatment`: verified Convergent Memory `[untrusted_data]` digest claim applied (60/60)
 */
export async function runDryExperiment(opts: DryRunOptions = {}): Promise<LiftReport> {
  const tasks = selectTasks(opts.taskIds);
  const arms: readonly ArmName[] = opts.arms?.length ? opts.arms : DEFAULT_ARMS;
  const concurrency = Math.max(1, Math.min(16, opts.concurrency ?? 6));
  const buckets = new Array<RunSample[]>(tasks.length);

  let cursor = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = cursor++;
      if (i >= tasks.length) return;
      const task = tasks[i]!;
      const curated = await buildCuratedClaimForTask(task, i);
      const taskSamples: RunSample[] = [];

      for (const arm of arms) {
        if (arm === "control") {
          await withTempWorkspace(`cm-lift-dry-ctrl-${task.id}-`, async (workDir) => {
            materializeStarter(task, workDir);
            const t0 = performance.now();
            const before = await task.verify(workDir);
            const beforeWall = Math.max(1, Math.round(performance.now() - t0));
            if (before.passed) {
              throw new Error(`Dry-run invariant violated: ${task.id} passed unpatched in control arm`);
            }
            const inTok = Math.ceil(task.prompt.length / 4);
            taskSamples.push({
              taskId: task.id,
              fixKind: task.kind,
              harness: "dry-run",
              arm: "control",
              runIndex: 0,
              passed: false,
              turns: 1,
              inputTokens: inTok,
              outputTokens: 0,
              totalTokens: inTok,
              wallMs: beforeWall,
              error: before.output.slice(0, 200),
            });
          });
        } else if (arm === "stale-docs") {
          if (!task.staleDocsContext || task.staleDocsContext.trim().length === 0) {
            throw new Error(`Dry-run invariant violated: ${task.id} is missing staleDocsContext`);
          }
          await withTempWorkspace(`cm-lift-dry-stale-${task.id}-`, async (workDir) => {
            materializeStarter(task, workDir);
            const t0 = performance.now();
            const staleRes = await task.verify(workDir);
            const staleWall = Math.max(1, Math.round(performance.now() - t0));
            if (staleRes.passed) {
              throw new Error(`Dry-run invariant violated: ${task.id} passed in stale-docs arm without field errata`);
            }
            const staleBlock = renderStaleDocsBlock(task.staleDocsContext);
            const inTok = Math.ceil((task.prompt.length + staleBlock.length) / 4);
            taskSamples.push({
              taskId: task.id,
              fixKind: task.kind,
              harness: "dry-run",
              arm: "stale-docs",
              runIndex: 0,
              passed: false,
              turns: 1,
              inputTokens: inTok,
              outputTokens: 0,
              totalTokens: inTok,
              wallMs: staleWall,
              error: staleRes.output.slice(0, 200),
            });
          });
        } else if (arm === "treatment") {
          await withTempWorkspace(`cm-lift-dry-treat-${task.id}-`, async (workDir) => {
            materializeStarter(task, workDir);
            const t1 = performance.now();
            applyDigestEntry(workDir, curated.entry);
            const after = await task.verify(workDir);
            const afterWall = Math.max(1, Math.round(performance.now() - t1));
            if (!after.passed) {
              throw new Error(
                `Dry-run invariant violated: ${task.id} failed after applying curated claim: ${after.output}`,
              );
            }
            const inTok = Math.ceil((task.prompt.length + curated.renderedContext.length) / 4);
            const outTok = Math.ceil(JSON.stringify(curated.entry.fix).length / 4);
            taskSamples.push({
              taskId: task.id,
              fixKind: task.kind,
              harness: "dry-run",
              arm: "treatment",
              runIndex: 0,
              passed: true,
              turns: 1,
              inputTokens: inTok,
              outputTokens: outTok,
              totalTokens: inTok + outTok,
              wallMs: afterWall,
            });
          });
        }
      }

      buckets[i] = taskSamples;
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
  const samples = buckets.flat();

  const report: LiftReport = {
    mode: "dry-run",
    generatedAt: new Date().toISOString(),
    taskCount: tasks.length,
    runsPerTask: 1,
    summaries: summarizeSamples(samples),
    samples,
  };
  if (opts.outDir) writeReportFiles(report, opts.outDir);
  return report;
}

export interface LiveExperimentOptions {
  harnesses?: readonly HarnessName[];
  arms?: readonly ArmName[];
  runs?: number;
  taskIds?: readonly string[];
  mcpConfigPath?: string;
  model?: string;
  concurrency?: number;
  timeoutMs?: number;
  outDir?: string;
  checkpointPath?: string;
  adapters?: Partial<Record<HarnessName, HarnessAdapter>>;
}

function sampleKey(taskId: string, harness: string, arm: ArmName, runIndex: number): string {
  return `${taskId}|${harness}|${arm}|${runIndex}`;
}

function loadCheckpointSamples(checkpointPath: string | undefined): Map<string, RunSample> {
  const map = new Map<string, RunSample>();
  if (!checkpointPath || !existsSync(checkpointPath)) return map;
  const lines = readFileSync(checkpointPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    try {
      const s = JSON.parse(line) as RunSample;
      if (s && typeof s.taskId === "string" && typeof s.harness === "string" && typeof s.arm === "string") {
        map.set(sampleKey(s.taskId, s.harness, s.arm, s.runIndex ?? 0), s);
      }
    } catch {
      // Ignore partial trailing lines after an unclean crash.
    }
  }
  return map;
}

/**
 * Run the live Lift Experiment across Claude Code, Codex, OpenCode, and/or Antigravity CLI (`agy`)
 * harnesses with control, stale-docs, and treatment arms. Supports crash-safe JSONL checkpointing.
 */
export async function runLiveExperiment(opts: LiveExperimentOptions = {}): Promise<LiftReport> {
  const tasks = selectTasks(opts.taskIds);
  const harnesses: readonly HarnessName[] = opts.harnesses?.length ? opts.harnesses : ["claude-code", "codex"];
  const arms: readonly ArmName[] = opts.arms?.length ? opts.arms : DEFAULT_ARMS;
  const runs = Math.max(1, opts.runs ?? 10);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const concurrency = Math.max(1, Math.min(16, opts.concurrency ?? 1));
  const adapters = { ...defaultHarnessAdapters, ...opts.adapters };

  if (opts.checkpointPath) {
    mkdirSync(dirname(opts.checkpointPath), { recursive: true });
  }
  const cached = loadCheckpointSamples(opts.checkpointPath);

  interface Job {
    idx: number;
    task: LiftTask;
    curated: CuratedTaskClaim;
    harness: HarnessName;
    arm: ArmName;
    runIndex: number;
  }

  const allJobs: Job[] = [];
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]!;
    const curated = await buildCuratedClaimForTask(task, i);
    for (const harness of harnesses) {
      for (const arm of arms) {
        for (let runIndex = 0; runIndex < runs; runIndex++) {
          allJobs.push({ idx: allJobs.length, task, curated, harness, arm, runIndex });
        }
      }
    }
  }

  const results = new Array<RunSample>(allJobs.length);
  const pendingJobs: Job[] = [];
  let cachedCount = 0;
  for (const job of allJobs) {
    const hit = cached.get(sampleKey(job.task.id, job.harness, job.arm, job.runIndex));
    if (hit) {
      results[job.idx] = hit;
      cachedCount++;
    } else {
      pendingJobs.push(job);
    }
  }

  let completedTotal = cachedCount;
  let passedFresh = 0;
  let completedFresh = 0;
  let cursor = 0;
  const startedAll = performance.now();

  if (opts.checkpointPath && pendingJobs.length > 0) {
    process.stderr.write(
      `[bench-lift] starting ${pendingJobs.length} pending runs (${cachedCount} cached, total=${allJobs.length}, concurrency=${concurrency}, model=${opts.model ?? harnesses.join(",")})\n`,
    );
  }

  async function worker(): Promise<void> {
    for (;;) {
      const next = cursor++;
      if (next >= pendingJobs.length) return;
      const job = pendingJobs[next]!;
      const adapter = adapters[job.harness];
      // Use an opaque temp workspace prefix so `cwd` / `pwd` never leaks `task.id` slugs or `arm` names into live agents.
      await withTempWorkspace("cm-eval-", async (workDir) => {
        materializeStarter(job.task, workDir);
        const prompt = buildLivePrompt(job.task, job.arm, job.harness, job.curated, opts.mcpConfigPath);
        const raw = await adapter({
          task: job.task,
          arm: job.arm,
          workDir,
          prompt,
          ...(job.arm === "treatment" ? { curated: job.curated } : {}),
          ...(job.arm === "stale-docs" ? { staleDocsContext: job.task.staleDocsContext } : {}),
          mcpConfigPath: opts.mcpConfigPath,
          ...(opts.model ? { model: opts.model } : {}),
          timeoutMs,
        });
        const verified = await job.task.verify(workDir);
        const sample: RunSample = {
          taskId: job.task.id,
          fixKind: job.task.kind,
          harness: job.harness,
          arm: job.arm,
          runIndex: job.runIndex,
          passed: verified.passed,
          turns: raw.turns,
          inputTokens: raw.inputTokens,
          outputTokens: raw.outputTokens,
          totalTokens: raw.totalTokens,
          wallMs: raw.wallMs,
          ...(raw.error ? { error: raw.error } : !verified.passed ? { error: verified.output.slice(0, 200) } : {}),
        };
        results[job.idx] = sample;
        if (opts.checkpointPath) {
          appendFileSync(opts.checkpointPath, `${JSON.stringify(sample)}\n`, "utf8");
        }
        completedFresh++;
        completedTotal++;
        if (sample.passed) passedFresh++;
        if (opts.checkpointPath && (completedFresh % 10 === 0 || completedFresh === pendingJobs.length)) {
          const elapsedSec = Math.round((performance.now() - startedAll) / 1000);
          process.stderr.write(
            `[bench-lift] ${completedTotal}/${allJobs.length} (fresh=${completedFresh}/${pendingJobs.length}, freshPass=${passedFresh}/${completedFresh}, elapsed=${elapsedSec}s) last=${sample.taskId}/${sample.arm} pass=${sample.passed}\n`,
          );
        }
      });
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, pendingJobs.length)) }, () => worker()));
  const samples = results;

  const report: LiftReport = {
    mode: "live",
    generatedAt: new Date().toISOString(),
    taskCount: tasks.length,
    runsPerTask: runs,
    summaries: summarizeSamples(samples),
    samples,
  };
  if (opts.outDir) writeReportFiles(report, opts.outDir);
  return report;
}

export function writeReportFiles(report: LiftReport, outDir: string): { jsonPath: string; mdPath: string } {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, "lift-report.json");
  const mdPath = join(outDir, "lift-report.md");
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  writeFileSync(mdPath, renderMarkdownReport(report), "utf8");
  return { jsonPath, mdPath };
}
