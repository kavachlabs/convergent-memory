/**
 * PostToolUse harness hook runtime and scaffolding (`rooms-mcp hook post-tool-use`, `rooms-mcp init --hooks`).
 *
 * Security & privacy invariants:
 *  - Normalise and redact locally on device before matching; raw error text never leaves the machine.
 *  - Verify all active claims of the room's digest via LogVerifier (R2/R3-safe, no bearer on log reads).
 *  - Output is always rendered through client-core's fixed template prefixed with `[untrusted_data]`.
 *  - Served claim_ids are tracked in 0600 `hook-state.json` for automatic exit-0 recovery receipts (only when an exact
 *    MAJOR.MINOR.PATCH version is known and a token is configured).
 *  - Always fails open (exit 0) when offline, unconfigured, unallowlisted, or when log verification fails.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  buildSignedReceipt,
  DEFAULT_ALLOWLIST,
  filterDigest,
  isCliAllowed,
  normalizeError,
  renderClaimsDetailed,
  roomForCli,
  roomForPackage,
  roomForUrl,
  type Allowlist,
} from "@cm/client-core";
import {
  formatVersion,
  MAX_ERROR_TEXT_LENGTH,
  parseVersion,
  UNTRUSTED_LABEL,
  type ReceiptInput,
} from "@cm/shared";
import { configDir, ensureDir, loadConfig, writeSecret, type KeyPair } from "./config";
import { createGateway } from "./gateway";
import { createLogVerifier } from "./logVerifier";

export type HookHarness = "claude-code" | "cursor" | "codex";
export const HOOK_HARNESSES: readonly HookHarness[] = ["claude-code", "cursor", "codex"];

export function isHookHarness(v: unknown): v is HookHarness {
  return typeof v === "string" && (HOOK_HARNESSES as readonly string[]).includes(v);
}

const HOOK_STATE_FILE = "hook-state.json";
const HOOK_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STATE_ENTRIES = 200;
const DEFAULT_HOOK_TIMEOUT_MS = 3_000;

export interface HookStateEntry {
  claim_id: string;
  room: string;
  version?: string;
  command?: string;
  cwd?: string;
  harness: HookHarness;
  served_at: number;
}

export interface HookStateFile {
  served: HookStateEntry[];
}

export interface ParsedToolEvent {
  harness: HookHarness;
  toolName: string;
  command: string;
  cwd?: string;
  url?: string;
  exitCode?: number;
  isError: boolean;
  isRecovery: boolean;
  errorText: string;
}

export interface ExtractedTarget {
  room: string;
  version?: string;
  pkgName?: string;
}

export interface HookRunOptions {
  harness: HookHarness;
  stdin: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  allowlist?: Allowlist;
  now?: () => number;
  timeoutMs?: number;
}

export interface HookRunResult {
  exitCode: 0;
  stdout?: string;
}

type Obj = Record<string, unknown>;

function asObj(v: unknown): Obj | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : null;
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) ? v : undefined;
}

function extractResponseText(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v
      .map((item) => {
        if (typeof item === "string") return item;
        const o = asObj(item);
        return o ? asStr(o.text) || asStr(o.content) : "";
      })
      .filter(Boolean)
      .join("\n");
  }
  const o = asObj(v);
  if (!o) return "";
  const parts: string[] = [];
  if (typeof o.error === "string") parts.push(o.error);
  if (typeof o.stderr === "string") parts.push(o.stderr);
  if (typeof o.stdout === "string") parts.push(o.stdout);
  if (typeof o.output === "string") parts.push(o.output);
  if (o.content !== undefined) {
    const c = extractResponseText(o.content);
    if (c) parts.push(c);
  }
  return parts.filter(Boolean).join("\n");
}

function exactVersion(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const cleaned = v.trim().replace(/^[v=^~]+/, "");
  const parsed = parseVersion(cleaned);
  return parsed ? formatVersion(parsed) : undefined;
}

const COMMAND_TOOL_RE = /^(?:bash|shell|exec|terminal|run_command|sh|zsh|afterShellExecution)$/i;

/** Parse PostToolUse JSON from Claude Code, Cursor, or Codex. Returns null on empty/malformed stdin. */
export function parseToolEvent(raw: string, harness: HookHarness): ParsedToolEvent | null {
  if (!raw || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const root = asObj(parsed);
  if (!root) return null;

  const toolName = asStr(root.tool_name) || asStr(root.toolName) || asStr(root.hook_event_name);
  const input = asObj(root.tool_input) ?? asObj(root.input);
  const resp = asObj(root.tool_response) ?? asObj(root.tool_output) ?? asObj(root.result);

  const command =
    asStr(input?.command) ||
    asStr(input?.cmd) ||
    asStr(root.command) ||
    asStr(root.cmd);
  const url = asStr(input?.url) || asStr(root.url) || undefined;

  const cwdRaw =
    asStr(root.cwd) ||
    (Array.isArray(root.workspace_roots) && typeof root.workspace_roots[0] === "string" ? root.workspace_roots[0] : "");
  const cwd = cwdRaw || undefined;

  let exitCode =
    asInt(root.exit_code) ??
    asInt(root.exitCode) ??
    asInt(resp?.exit_code) ??
    asInt(resp?.exitCode);

  const errorField = asStr(root.error) || asStr(resp?.error);
  const textParts = [
    errorField,
    asStr(root.stderr),
    asStr(resp?.stderr),
    asStr(root.stdout),
    asStr(resp?.stdout),
    asStr(root.output),
    typeof root.tool_response === "string" ? root.tool_response : "",
    typeof root.tool_output === "string" ? root.tool_output : "",
    extractResponseText(resp?.content),
  ].filter(Boolean);
  const combinedText = textParts.join("\n").trim();

  if (exitCode === undefined && combinedText) {
    const m = /\bexit code[: ]+(\d{1,3})\b/i.exec(combinedText);
    if (m) exitCode = Number(m[1]);
  }

  const hookEvent = asStr(root.hook_event_name);
  const statusStr = asStr(root.status).toLowerCase();
  const explicitErrorFlag =
    root.is_error === true ||
    resp?.is_error === true ||
    root.interrupted === true ||
    resp?.interrupted === true ||
    hookEvent === "PostToolUseFailure" ||
    statusStr === "error" ||
    statusStr === "failed" ||
    errorField.length > 0;

  const isError = exitCode !== undefined ? exitCode !== 0 : explicitErrorFlag;
  const isCommandTool = command.trim().length > 0 || COMMAND_TOOL_RE.test(toolName);
  const isRecovery = !isError && (exitCode === 0 || (isCommandTool && exitCode === undefined));

  const boundedError =
    combinedText.length > MAX_ERROR_TEXT_LENGTH ? combinedText.slice(0, MAX_ERROR_TEXT_LENGTH) : combinedText;

  return {
    harness,
    toolName,
    command: command.trim(),
    ...(cwd ? { cwd } : {}),
    ...(url ? { url } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    isError,
    isRecovery,
    errorText: boundedError,
  };
}

const JS_LAUNCHERS = new Set(["npx", "pnpx", "bunx", "yarn", "npm"]);
const PY_LAUNCHERS = new Set(["uvx", "poetry", "pipenv", "py"]);
const SUBCMD_WRAPPERS = new Set(["exec", "dlx", "x", "run"]);
/** Allowlisted CLIs that also wrap sub-tools or execute user code/tests/builds. */
const DRIVER_CLIS = new Set(["pnpm", "bun", "deno", "uv", "cargo", "go", "pytest", "vitest", "tsc"]);
const PACKAGE_RUNNER_DRIVERS = new Set(["pnpm", "bun", "deno", "uv"]);
const SHELL_PREAMBLE_CMDS = new Set(["cd", "export", "source", ".", "set"]);

function isPyLauncher(lower: string): boolean {
  return PY_LAUNCHERS.has(lower) || /^python(?:\d+(?:\.\d+)?)?$/.test(lower);
}

function commandTokens(command: string): string[] {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const tok = parts[i]!;
    if (tok === "&&" || tok === ";") {
      if (out.length > 0 && SHELL_PREAMBLE_CMDS.has(out[0]!.toLowerCase())) {
        out.length = 0;
        continue;
      }
      break;
    }
    if (tok === "||" || tok === "|") break;
    const onlyEnvSoFar = out.length === 0 || out.every((t) => t.toLowerCase() === "env");
    if (onlyEnvSoFar && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    const base = tok.startsWith("-") || tok.startsWith("+") ? tok : tok.replace(/^.*[/\\]/, "");
    out.push(base);
    if (out.length >= 8) break;
  }
  return out;
}

async function readJsonSafe<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function findNpmVersion(pkgName: string, cwd: string | undefined): Promise<string | undefined> {
  if (!cwd) return undefined;
  const nmPkg = await readJsonSafe<{ version?: string }>(join(cwd, "node_modules", pkgName, "package.json"));
  const nmExact = exactVersion(nmPkg?.version);
  if (nmExact) return nmExact;

  const rootPkg = await readJsonSafe<{
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>(join(cwd, "package.json"));
  const spec = rootPkg?.dependencies?.[pkgName] ?? rootPkg?.devDependencies?.[pkgName];
  return exactVersion(spec);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function versionFromText(text: string, ...hints: (string | undefined)[]): string | undefined {
  for (const hint of hints) {
    if (!hint) continue;
    const escaped = escapeRegex(hint);
    const m = new RegExp(`${escaped}(?:==|[@/\\s:v-])+?(\\d+\\.\\d+\\.\\d+(?:-[A-Za-z0-9.-]+)?)`, "i").exec(text);
    if (m?.[1]) {
      const exact = exactVersion(m[1]);
      if (exact) return exact;
    }
  }
  return undefined;
}

export const KNOWN_PYPI_PKGS: readonly string[] = [
  "anthropic",
  "openai",
  "stripe",
  "supabase",
  "langchain",
  "langchain-core",
  "langchain-openai",
  "langchain-anthropic",
  "langgraph",
  "llama-index",
  "crewai",
  "auth0-python",
  "azure-ai-projects",
  "mcp",
  "fastapi",
  "pydantic",
  "pydantic-core",
  "pydantic-settings",
  "sqlalchemy",
  "alembic",
  "httpx",
  "litellm",
  "vllm",
  "modal",
  "ray",
  "uvicorn",
  "starlette",
  "pytest",
  "ruff",
  "polars",
  "pandas",
  "numpy",
  "google-genai",
  "redis",
  "upstash-redis",
  "boto3",
  "psycopg",
];

/** Python import / namespace aliases where module or path spelling differs from `pkg.replace(/-/g, "_")`. */
const PYPI_IMPORT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "google-genai": ["google.genai", "google_genai"],
  "pydantic-core": ["pydantic_core"],
  "pydantic-settings": ["pydantic_settings"],
  "upstash-redis": ["upstash_redis"],
  "llama-index": ["llama_index"],
  "langchain-core": ["langchain_core"],
  "langchain-openai": ["langchain_openai"],
  "langchain-anthropic": ["langchain_anthropic"],
  "auth0-python": ["auth0", "auth0_python"],
  "azure-ai-projects": ["azure.ai.projects", "azure_ai_projects"],
  psycopg: ["psycopg", "psycopg_binary", "psycopg_pool"],
};

const SITE_PACKAGES_PATH_ALIASES: Readonly<Record<string, string>> = {
  "google/genai": "google-genai",
  "azure/ai/projects": "azure-ai-projects",
  auth0: "auth0-python",
  psycopg_binary: "psycopg",
  psycopg_pool: "psycopg",
};

function candidatePypiPackages(allowlist: Allowlist): string[] {
  const seen = new Set<string>();
  for (const entry of allowlist.packages) {
    if (entry.startsWith("pypi/") && !entry.includes("*")) {
      seen.add(entry.slice(5).toLowerCase());
    }
  }
  for (const pkg of KNOWN_PYPI_PKGS) seen.add(pkg.toLowerCase());
  return [...seen];
}

function matchesPypiPackageInText(pkg: string, text: string, strictDottedOnly: boolean): boolean {
  if (pkg === "google-genai" && /\bfrom\s+google\s+import\s+genai\b/i.test(text)) return true;
  const mod = pkg.replace(/-/g, "_");
  const aliases = PYPI_IMPORT_ALIASES[pkg] ?? [];
  const names = [...new Set([pkg, mod, ...aliases])];
  for (const name of names) {
    const esc = escapeRegex(name);
    if (strictDottedOnly) {
      // Outside explicit Python context, match unambiguous Python dotted access or import statements (`httpx.ConnectError`, `from fastapi import ...`, `pydantic_core`).
      if (
        (name.includes("_") || name.includes(".")) &&
        new RegExp(`(?:^|[^A-Za-z0-9_-])${esc}(?:$|[^A-Za-z0-9_-])`, "i").test(text)
      ) {
        return true;
      }
      if (new RegExp(`\\b(?:from\\s+${esc}\\s+import|import\\s+${esc}|${esc}\\.[A-Za-z_][A-Za-z0-9_]*)\\b`, "i").test(text)) {
        return true;
      }
    } else if (new RegExp(`(?:^|[^A-Za-z0-9_-])${esc}(?:$|[^A-Za-z0-9_-])`, "i").test(text)) {
      return true;
    }
  }
  return false;
}

function isPythonEvent(command: string, errorText: string): boolean {
  if (
    /\b(?:python\d*(?:\.\d+)?|py|pytest|ruff|uv|uvx|pip\d*|poetry|pipenv|uvicorn|gunicorn|fastapi|alembic|modal|vllm|litellm|ray|crewai)\b|\.py\b/i.test(
      command,
    )
  ) {
    return true;
  }
  return /traceback \(most recent call last\)|site-packages\/|\.dist-info\b|\bFile "[^"]+\.py"|\b(?:ImportError|ModuleNotFoundError|AttributeError|KeyError|ValueError|IndentationError|NameError|ZeroDivisionError|ValidationError|PydanticUserError|PydanticSchemaGenerationError|OperationalError|InterfaceError|ProgrammingError|FastAPIError)\b|\bfrom\s+[a-z_][a-z0-9_.]*\s+import\b|\bpython\d*(?:\.\d+)?\b/i.test(
    errorText,
  );
}

function isRustEvent(command: string, errorText: string): boolean {
  if (/\b(?:cargo|rustc|rustup)\b/i.test(command)) return true;
  return /\berror\[E\d{4}\]|\brustc\b|\.cargo\/registry\/|\bCargo\.toml\b|\b[A-Za-z0-9_-]+\.rs:\d+/i.test(errorText);
}

/**
 * Extract an allowlisted room target + optional version from the tool event & workspace.
 * Never returns non-allowlisted targets.
 */
export async function extractTargetAndVersion(
  ev: ParsedToolEvent,
  allowlist: Allowlist = DEFAULT_ALLOWLIST,
): Promise<ExtractedTarget | null> {
  // 1. CLI command target (e.g. `supabase ...`, `npx -y prisma ...`, `pnpm dlx drizzle-kit ...`, `uv run ruff ...`).
  //    Generic drivers (`cargo`, `go`, `pytest`, `uv`, `pnpm`, `bun`, `deno`, `vitest`, `tsc`) record a fallback CLI
  //    so inner SDK/crate/module errors resolve to their package room first, while CLI-level errors resolve to `cli:<driver>`.
  const toks = commandTokens(ev.command);
  let wrapperEcosystem: "js" | "py" | null = null;
  let fallbackDriverCli: string | null = null;
  let nonAllowedCmdBinary: string | null = null;

  for (let i = 0; i < toks.length; i++) {
    const raw = toks[i]!;
    const lower = raw.toLowerCase();
    if (lower === "env") continue;
    if (lower.startsWith("-") || lower.startsWith("+")) {
      if (nonAllowedCmdBinary === null) continue;
      break;
    }
    if (JS_LAUNCHERS.has(lower)) {
      wrapperEcosystem ??= "js";
      continue;
    }
    if (isPyLauncher(lower)) {
      wrapperEcosystem ??= "py";
      continue;
    }
    if (SUBCMD_WRAPPERS.has(lower) && i > 0) continue;

    if (DRIVER_CLIS.has(lower)) {
      if (lower === "pnpm" || lower === "bun" || lower === "deno") wrapperEcosystem ??= "js";
      if (lower === "uv" || lower === "pytest") wrapperEcosystem ??= "py";
      if (isCliAllowed(lower, allowlist)) fallbackDriverCli = lower;
      if (PACKAGE_RUNNER_DRIVERS.has(lower)) continue;
      break;
    }

    if (isCliAllowed(lower, allowlist)) {
      const room = roomForCli(lower, allowlist);
      if (room) {
        const version = (await findNpmVersion(lower, ev.cwd)) ?? versionFromText(ev.errorText, lower);
        return { room, ...(version ? { version } : {}), pkgName: lower };
      }
    }
    nonAllowedCmdBinary = lower;
    break;
  }

  // 2. Explicit filesystem / module path matches in errorText (unambiguous by ecosystem path)
  // 2a. npm package in node_modules path
  const nmMatches = ev.errorText.matchAll(
    /node_modules\/(@[a-z0-9~-][a-z0-9._~-]*\/[a-z0-9~-][a-z0-9._~-]*|[a-z0-9~-][a-z0-9._~-]*)/gi,
  );
  for (const m of nmMatches) {
    const pkg = m[1]!.toLowerCase();
    if (pkg === fallbackDriverCli) continue;
    const room = roomForPackage(`npm/${pkg}`, allowlist);
    if (room) {
      const version = (await findNpmVersion(pkg, ev.cwd)) ?? versionFromText(ev.errorText, pkg);
      return { room, ...(version ? { version } : {}), pkgName: pkg };
    }
  }

  // 2b. Python site-packages path (including multi-segment namespace packages like `site-packages/google/genai/...`)
  const pyPathMatches = ev.errorText.matchAll(/site-packages\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,2})/gi);
  for (const m of pyPathMatches) {
    const cleanSegs = m[1]!
      .split("/")
      .map((s) => s.replace(/\.py$/i, "").replace(/-\d+\.\d+.*\.dist-info$/i, "").toLowerCase())
      .filter(Boolean);
    for (let len = Math.min(3, cleanSegs.length); len >= 1; len--) {
      const subPath = cleanSegs.slice(0, len).join("/");
      const candidates = [
        SITE_PACKAGES_PATH_ALIASES[subPath],
        subPath.replace(/[/_]+/g, "-"),
      ].filter((x): x is string => Boolean(x));
      for (const pkg of candidates) {
        if (pkg === fallbackDriverCli) continue;
        const room = roomForPackage(`pypi/${pkg}`, allowlist);
        if (room) {
          const version = versionFromText(ev.errorText, pkg, pkg.replace(/-/g, "_"), ...(PYPI_IMPORT_ALIASES[pkg] ?? []));
          return { room, ...(version ? { version } : {}), pkgName: pkg };
        }
      }
    }
  }

  // 2c. Rust `.cargo/registry/src/<index>/<crate>-<version>/`
  const cargoRegMatches = ev.errorText.matchAll(
    /\.cargo\/registry\/src\/[^/\s]+\/([a-z0-9][a-z0-9_-]{0,63})-(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\//gi,
  );
  for (const m of cargoRegMatches) {
    const crate = m[1]!.toLowerCase();
    const room = roomForPackage(`crates/${crate}`, allowlist);
    if (room) {
      const version = exactVersion(m[2]) ?? versionFromText(ev.errorText, crate);
      return { room, ...(version ? { version } : {}), pkgName: crate };
    }
  }

  // 2d. Go module paths (`github.com/<org>/<repo>[/vN][@vX.Y.Z]`, `google.golang.org/<pkg>[/vN][@vX.Y.Z]`)
  const goMatches = ev.errorText.matchAll(
    /\b((?:github\.com\/[A-Za-z0-9._~-]+\/[A-Za-z0-9._~-]+|google\.golang\.org\/[A-Za-z0-9._~-]+)(?:\/v\d+)?)(?:@v?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?))?/g,
  );
  for (const m of goMatches) {
    const mod = m[1]!;
    const room = roomForPackage(`go/${mod}`, allowlist);
    if (room) {
      const version = exactVersion(m[2]) ?? versionFromText(ev.errorText, mod);
      return { room, ...(version ? { version } : {}), pkgName: mod };
    }
  }

  // 3. Scoped npm package `@scope/pkg` in errorText
  const scopedMatches = ev.errorText.matchAll(/@[a-z0-9~-][a-z0-9._~-]*\/[a-z0-9~-][a-z0-9._~-]*/gi);
  for (const m of scopedMatches) {
    const pkg = m[0].toLowerCase();
    const room = roomForPackage(`npm/${pkg}`, allowlist);
    if (room) {
      const version = (await findNpmVersion(pkg, ev.cwd)) ?? versionFromText(ev.errorText, pkg);
      return { room, ...(version ? { version } : {}), pkgName: pkg };
    }
  }

  const isPython = wrapperEcosystem === "py" || isPythonEvent(ev.command, ev.errorText);
  const isRust = isRustEvent(ev.command, ev.errorText);
  const pypiCandidates = candidatePypiPackages(allowlist);

  // 4. Python traceback / exception matching (runs BEFORE bare npm scan in Python context so dual-ecosystem SDKs
  //    like `openai`, `stripe`, `supabase`, `langchain`, `redis` map to `pkg:pypi/...` on Python tracebacks).
  if (isPython) {
    for (const pkg of pypiCandidates) {
      if (pkg === fallbackDriverCli) continue;
      if (matchesPypiPackageInText(pkg, ev.errorText, false)) {
        const room = roomForPackage(`pypi/${pkg}`, allowlist);
        if (room) {
          const version = versionFromText(ev.errorText, pkg, pkg.replace(/-/g, "_"), ...(PYPI_IMPORT_ALIASES[pkg] ?? []));
          return { room, ...(version ? { version } : {}), pkgName: pkg };
        }
      }
    }
  }

  // 5. Rust crate mentions in `cargo` / `rustc` compiler errors (e.g. `unresolved import \`axum::Router\``)
  if (isRust) {
    for (const entry of allowlist.packages) {
      if (!entry.startsWith("crates/") || entry.includes("*")) continue;
      const crate = entry.slice(7).toLowerCase();
      const mod = crate.replace(/-/g, "_");
      const re = new RegExp(`(?:^|[^A-Za-z0-9_-])(?:${escapeRegex(crate)}|${escapeRegex(mod)})(?:$|[^A-Za-z0-9_-])`, "i");
      if (re.test(ev.errorText)) {
        const room = roomForPackage(entry, allowlist);
        if (room) {
          const version = versionFromText(ev.errorText, crate, mod);
          return { room, ...(version ? { version } : {}), pkgName: crate };
        }
      }
    }
  }

  // 6. JS/TS dependencies declared in cwd/package.json and bare npm packages in allowlist
  if (!isPython && !isRust) {
    if (ev.cwd) {
      const rootPkg = await readJsonSafe<{
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      }>(join(ev.cwd, "package.json"));
      const deps = { ...rootPkg?.dependencies, ...rootPkg?.devDependencies };
      const hay = `${ev.command}\n${ev.errorText}`.toLowerCase();
      for (const pkg of Object.keys(deps)) {
        if (pkg.toLowerCase() === fallbackDriverCli) continue;
        const room = roomForPackage(`npm/${pkg}`, allowlist);
        if (room && hay.includes(pkg.toLowerCase())) {
          const version = (await findNpmVersion(pkg, ev.cwd)) ?? versionFromText(ev.errorText, pkg);
          return { room, ...(version ? { version } : {}), pkgName: pkg };
        }
      }
    }

    for (const entry of allowlist.packages) {
      if (!entry.startsWith("npm/") || entry.includes("*")) continue;
      const pkg = entry.slice(4);
      if (pkg.startsWith("@") || pkg.toLowerCase() === fallbackDriverCli) continue;
      const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegex(pkg)}(?:$|[^A-Za-z0-9_-])`, "i");
      if (re.test(ev.errorText)) {
        const room = roomForPackage(entry, allowlist);
        if (room) {
          const version = (await findNpmVersion(pkg, ev.cwd)) ?? versionFromText(ev.errorText, pkg);
          return { room, ...(version ? { version } : {}), pkgName: pkg };
        }
      }
    }

    // Unambiguous Python dotted/underscore identifiers even when command didn't name `python` (e.g. `./run.sh` printing `pydantic_core._pydantic_core.ValidationError` or `google.genai.errors.ClientError`).
    for (const pkg of pypiCandidates) {
      if (pkg === fallbackDriverCli) continue;
      if (matchesPypiPackageInText(pkg, ev.errorText, true)) {
        const room = roomForPackage(`pypi/${pkg}`, allowlist);
        if (room) {
          const version = versionFromText(ev.errorText, pkg, pkg.replace(/-/g, "_"), ...(PYPI_IMPORT_ALIASES[pkg] ?? []));
          return { room, ...(version ? { version } : {}), pkgName: pkg };
        }
      }
    }
  }

  // 7. Invoked CLI binary that corresponds to an allowlisted PyPI or npm package (e.g. `uvicorn main:app`, `modal deploy`, `vllm serve`, `litellm --model ...`, `npx esbuild`)
  if (nonAllowedCmdBinary) {
    if (wrapperEcosystem !== "js") {
      const pyPkg = nonAllowedCmdBinary.replace(/_/g, "-");
      const pyRoom = roomForPackage(`pypi/${pyPkg}`, allowlist);
      if (pyRoom) {
        const version = versionFromText(ev.errorText, pyPkg, nonAllowedCmdBinary);
        return { room: pyRoom, ...(version ? { version } : {}), pkgName: pyPkg };
      }
    }
    if (wrapperEcosystem !== "py") {
      const npmRoom = roomForPackage(`npm/${nonAllowedCmdBinary}`, allowlist);
      if (npmRoom) {
        const version = (await findNpmVersion(nonAllowedCmdBinary, ev.cwd)) ?? versionFromText(ev.errorText, nonAllowedCmdBinary);
        return { room: npmRoom, ...(version ? { version } : {}), pkgName: nonAllowedCmdBinary };
      }
    }
  }

  // 8. Fallback to the allowlisted driver CLI (`cli:cargo`, `cli:go`, `cli:pytest`, `cli:uv`, `cli:pnpm`, `cli:bun`, `cli:deno`, `cli:vitest`, `cli:tsc`)
  if (fallbackDriverCli) {
    const room = roomForCli(fallbackDriverCli, allowlist);
    if (room) {
      const version = (await findNpmVersion(fallbackDriverCli, ev.cwd)) ?? versionFromText(ev.errorText, fallbackDriverCli);
      return { room, ...(version ? { version } : {}), pkgName: fallbackDriverCli };
    }
  }

  // 9. Allowlisted docs URL
  if (ev.url) {
    const room = roomForUrl(ev.url, allowlist);
    if (room) return { room };
  }
  const urlMatch = /https?:\/\/[^\s"'<>]+/i.exec(ev.errorText);
  if (urlMatch) {
    const room = roomForUrl(urlMatch[0], allowlist);
    if (room) return { room };
  }

  return null;
}

export function hookStatePath(dir = configDir()): string {
  return join(dir, HOOK_STATE_FILE);
}

export async function loadHookState(dir: string, nowMs = Date.now()): Promise<HookStateFile> {
  const raw = await readJsonSafe<HookStateFile>(hookStatePath(dir));
  const list = Array.isArray(raw?.served) ? raw.served : [];
  const cutoff = nowMs - HOOK_STATE_TTL_MS;
  return {
    served: list.filter(
      (e) =>
        e &&
        typeof e.claim_id === "string" &&
        typeof e.room === "string" &&
        typeof e.served_at === "number" &&
        e.served_at >= cutoff,
    ),
  };
}

export async function saveHookState(dir: string, state: HookStateFile): Promise<void> {
  await ensureDir(dir);
  const trimmed = state.served.slice(-MAX_STATE_ENTRIES);
  await writeSecret(hookStatePath(dir), JSON.stringify({ served: trimmed }, null, 2) + "\n");
}

function sameCommand(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ");
  const na = norm(a);
  const nb = norm(b);
  if (na === nb) return true;
  const ta = commandTokens(na).slice(0, 2).join(" ");
  const tb = commandTokens(nb).slice(0, 2).join(" ");
  return ta.length > 0 && ta === tb;
}

function formatHookOutput(harness: HookHarness, text: string): Record<string, unknown> {
  const safeText = text.includes(UNTRUSTED_LABEL) ? text : `[${UNTRUSTED_LABEL}]\n${text}`;
  if (harness === "cursor") {
    return {
      additional_context: safeText,
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: safeText,
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: safeText,
    },
  };
}

function withTimeoutFetch(baseFetch: typeof fetch, timeoutMs: number): typeof fetch {
  if (timeoutMs <= 0) return baseFetch;
  return (input, init) => {
    const signal = init?.signal ?? AbortSignal.timeout(timeoutMs);
    return baseFetch(input, { ...init, signal });
  };
}

/**
 * Run the PostToolUse hook end-to-end. Always resolves with exitCode 0 (fail-open).
 */
export async function runPostToolUseHook(opts: HookRunOptions): Promise<HookRunResult> {
  try {
    const env = opts.env ?? process.env;
    if (env.ROOMS_HOOKS_DISABLED === "1") return { exitCode: 0 };

    const dir = opts.configDir ?? configDir(env);
    const hasConfigFile = existsSync(join(dir, "config.json"));
    if (!hasConfigFile && !env.ROOMS_GATEWAY_URL) return { exitCode: 0 };

    const ev = parseToolEvent(opts.stdin, opts.harness);
    if (!ev) return { exitCode: 0 };

    const cfg = await loadConfig(dir, env);
    const now = opts.now ?? Date.now;
    const nowMs = now();
    const allowlist = opts.allowlist ?? DEFAULT_ALLOWLIST;
    const fetchImpl = opts.fetch ? opts.fetch : withTimeoutFetch(fetch, opts.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS);

    const extracted = await extractTargetAndVersion(ev, allowlist);

    if (ev.isError) {
      if (!extracted || !ev.errorText) return { exitCode: 0 };
      const norm = await normalizeError(ev.errorText);
      const gateway = createGateway(cfg.gateway_url, cfg.token, fetchImpl);
      const logVerifier = createLogVerifier({
        gateway,
        dir,
        ...(cfg.log_key ? { pinnedKey: cfg.log_key } : {}),
      });

      const digest = await gateway.getDigest(extracted.room);
      const activeClaims = (Array.isArray(digest.claims) ? digest.claims : []).filter((c) => c.state === "active");
      await logVerifier.verifyPromoted(
        activeClaims.map((entry) => ({ room: extracted.room, entry })),
        { room: extracted.room, digestVersion: digest.digest_version },
      );

      const matches = filterDigest(
        digest,
        { error_sig: norm.error_sig, ...(extracted.version ? { version: extracted.version } : {}) },
        extracted.version ? undefined : { allowUnknownVersion: true },
      );
      if (matches.length === 0) return { exitCode: 0 };

      const rendered = renderClaimsDetailed(matches);
      if (rendered.rendered.length === 0) return { exitCode: 0 };

      const state = await loadHookState(dir, nowMs);
      const exact = exactVersion(extracted.version);
      for (const m of rendered.rendered) {
        state.served = state.served.filter((s) => !(s.claim_id === m.claim_id && s.room === extracted.room));
        state.served.push({
          claim_id: m.claim_id,
          room: extracted.room,
          ...(exact ? { version: exact } : {}),
          ...(ev.command ? { command: ev.command } : {}),
          ...(ev.cwd ? { cwd: ev.cwd } : {}),
          harness: opts.harness,
          served_at: nowMs,
        });
      }
      await saveHookState(dir, state);

      return {
        exitCode: 0,
        stdout: JSON.stringify(formatHookOutput(opts.harness, rendered.text)),
      };
    }

    if (ev.isRecovery) {
      const state = await loadHookState(dir, nowMs);
      if (state.served.length === 0) return { exitCode: 0 };

      const matched: HookStateEntry[] = [];
      const remaining: HookStateEntry[] = [];
      for (const entry of state.served) {
        const roomMatch = extracted !== null && entry.room === extracted.room;
        const cmdMatch =
          Boolean(ev.cwd && entry.cwd && ev.cwd === entry.cwd && ev.command && entry.command && sameCommand(entry.command, ev.command));
        if (roomMatch || cmdMatch) matched.push(entry);
        else remaining.push(entry);
      }
      if (matched.length === 0) return { exitCode: 0 };

      await saveHookState(dir, { served: remaining });
      if (!cfg.token) return { exitCode: 0 };

      const kp = await readJsonSafe<KeyPair>(join(dir, "agent.key.json"));
      if (!kp?.privateKey) return { exitCode: 0 };

      const gateway = createGateway(cfg.gateway_url, cfg.token, fetchImpl);
      const envInfo = {
        runtime: `node${process.versions.node.split(".")[0]}`,
        os: process.platform,
        harness: opts.harness,
      };

      const byRoom = new Map<string, { receipt: ReceiptInput; sig: string }[]>();
      const recVersion = exactVersion(extracted?.version);
      for (const m of matched) {
        const version = recVersion ?? m.version;
        if (!version) continue;
        const signed = await buildSignedReceipt(
          { claim_id: m.claim_id, resolved: true, version, env: envInfo, at: nowMs },
          kp.privateKey,
        );
        if (!signed.ok) continue;
        const list = byRoom.get(m.room) ?? [];
        list.push(signed.value);
        byRoom.set(m.room, list);
      }

      for (const [roomId, batch] of byRoom) {
        await gateway.receipts(roomId, batch);
      }
    }

    return { exitCode: 0 };
  } catch {
    // Always fail open: never block a user's tool call when offline, unconfigured, or unverified.
    return { exitCode: 0 };
  }
}

export type ScaffoldTarget = HookHarness | "all";

async function writeJsonFile(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data, null, 2) + "\n", "utf8");
}

/**
 * Scaffold PostToolUse hook configuration for Claude Code, Cursor, or Codex in `projectDir` (idempotent merge).
 * Returns the list of written config file paths.
 */
export async function scaffoldHooks(target: ScaffoldTarget = "all", projectDir = process.cwd()): Promise<string[]> {
  const targets: HookHarness[] = target === "all" ? [...HOOK_HARNESSES] : [target];
  const written: string[] = [];

  for (const h of targets) {
    if (h === "claude-code" || h === "codex") {
      const file = join(projectDir, h === "claude-code" ? ".claude" : ".codex", "settings.json");
      const cmd = `rooms-mcp hook post-tool-use --harness ${h}`;
      const existing = (await readJsonSafe<Record<string, unknown>>(file)) ?? {};
      const hooksObj = (asObj(existing.hooks) ? { ...(existing.hooks as Obj) } : {}) as Record<string, unknown>;
      const list = Array.isArray(hooksObj.PostToolUse) ? [...(hooksObj.PostToolUse as unknown[])] : [];
      const already = list.some((item) => {
        const o = asObj(item);
        const nested = Array.isArray(o?.hooks) ? o.hooks : [];
        return nested.some((n) => asObj(n)?.command === cmd);
      });
      if (!already) {
        list.push({ matcher: "Bash", hooks: [{ type: "command", command: cmd }] });
      }
      hooksObj.PostToolUse = list;
      await writeJsonFile(file, { ...existing, hooks: hooksObj });
      written.push(file);
    } else if (h === "cursor") {
      const file = join(projectDir, ".cursor", "hooks.json");
      const cmd = "rooms-mcp hook post-tool-use --harness cursor";
      const existing = (await readJsonSafe<Record<string, unknown>>(file)) ?? {};
      const hooksObj = (asObj(existing.hooks) ? { ...(existing.hooks as Obj) } : {}) as Record<string, unknown>;
      const list = Array.isArray(hooksObj.postToolUse) ? [...(hooksObj.postToolUse as unknown[])] : [];
      const already = list.some((item) => asObj(item)?.command === cmd);
      if (!already) {
        list.push({ command: cmd });
      }
      hooksObj.postToolUse = list;
      await writeJsonFile(file, { version: existing.version ?? 1, ...existing, hooks: hooksObj });
      written.push(file);
    }
  }

  return written;
}
