import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  SUCCESS_STATUS_LT,
  type AddHeaderFix,
  type ChangeDefaultFix,
  type ConfigKeyFix,
  type FixKind,
  type MakeAsyncFix,
  type MinVersionFix,
  type MoveImportFix,
  type MoveResponseFieldFix,
  type RemoveParamFix,
  type RenameImportFix,
  type RenameParamFix,
  type RenameSymbolFix,
  type ReplaceChainFix,
  type SandboxProbeRequest,
  type SandboxVerdict,
} from "@cm/shared";
import { runIsolatedCommand, withIsolatedTempDir, type SubprocessResult } from "./executor";

export interface ProbeResponse extends SandboxVerdict {
  probe_id: string;
  before_exit_code: number;
  after_exit_code: number;
  cached?: boolean;
}

export interface ProbeRunOptions {
  runnerId: string;
  timeoutMs?: number;
  fixturesDir?: string;
}

function exitCodeToStatus(code: number): number {
  if (code === 0) return 200;
  if (code === 2) return 400;
  if (code === 124) return 504;
  if (code === 126 || code === 127) return 404;
  return 500;
}

function parseReportedStatus(stdout: string): number | undefined {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]!) as { status?: unknown };
      if (typeof parsed.status === "number" && Number.isInteger(parsed.status) && parsed.status >= 100 && parsed.status <= 599) {
        return parsed.status;
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return undefined;
}

export function resolveSubprocessOutcome(res: SubprocessResult): { status: number; exitCode: number } {
  if (res.timedOut) {
    return { status: 504, exitCode: 124 };
  }
  const reported = parseReportedStatus(res.stdout);
  if (res.exitCode === 0) {
    return { status: reported ?? 200, exitCode: 0 };
  }
  const status = reported !== undefined && reported >= 400 ? reported : exitCodeToStatus(res.exitCode);
  return { status, exitCode: res.exitCode };
}

function safePathWithin(workDir: string, relPath: string): string {
  const normalized = relPath.replace(/^\.\//, "");
  const target = resolve(workDir, normalized);
  const rel = relative(workDir, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("path escapes sandbox workspace");
  }
  return target;
}

function syntheticHeaderValue(kind: AddHeaderFix["value_kind"]): string {
  switch (kind) {
    case "uuid":
      return "550e8400-e29b-41d4-a716-446655440000";
    case "api_key":
      return "cm_test_key_00000000";
    case "bearer_token":
      return "Bearer cm_test_token_0000";
    case "api_version":
      return "2026-10-21";
    case "date":
      return "2026-10-21";
    case "content_type_json":
      return "application/json";
    case "content_type_form":
      return "application/x-www-form-urlencoded";
    case "boolean":
      return "true";
    case "integer":
      return "1";
    case "token":
      return "tok_sandbox_0000";
  }
}

/**
 * Materialize an isolated verification harness in `workDir` for any of the 9 FixKinds.
 * Each harness exposes `verify.mjs` (exiting non-zero + printing HTTP status before patch, exiting 0 + HTTP 200 after)
 * and a declarative target state that `applyTypedFix` mutates cleanly.
 */
function materializeBuiltinProbe(workDir: string, req: SandboxProbeRequest): void {
  const statePath = join(workDir, "probe-state.json");

  switch (req.kind) {
    case "rename_param": {
      const fix = req.fix as RenameParamFix;
      writeFileSync(statePath, JSON.stringify({ params: { [fix.from]: "probe_value" } }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const FROM = ${JSON.stringify(fix.from)};`,
          `const TO = ${JSON.stringify(fix.to)};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "const params = state.params || {};",
          "if (Object.prototype.hasOwnProperty.call(params, FROM) || !Object.prototype.hasOwnProperty.call(params, TO)) {",
          '  console.log(JSON.stringify({ status: 400, error: "deprecated_param" }));',
          "  process.exit(2);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "remove_param": {
      const fix = req.fix as RemoveParamFix;
      writeFileSync(statePath, JSON.stringify({ params: { [fix.param]: "legacy_value", ok: true } }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const REMOVED = ${JSON.stringify(fix.param)};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "const params = state.params || {};",
          "if (Object.prototype.hasOwnProperty.call(params, REMOVED)) {",
          '  console.log(JSON.stringify({ status: 400, error: "removed_param" }));',
          "  process.exit(2);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "add_header": {
      const fix = req.fix as AddHeaderFix;
      writeFileSync(statePath, JSON.stringify({ headers: {} }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const HEADER = ${JSON.stringify(fix.header.toLowerCase())};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "const headers = Object.fromEntries(Object.entries(state.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));",
          "if (typeof headers[HEADER] !== 'string' || headers[HEADER].length === 0) {",
          '  console.log(JSON.stringify({ status: 400, error: "missing_header" }));',
          "  process.exit(2);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "rename_import": {
      const fix = req.fix as RenameImportFix;
      mkdirSync(join(workDir, "mod"), { recursive: true });
      writeFileSync(
        join(workDir, "mod", "provider.mjs"),
        `export const ${fix.to.replace(/[^A-Za-z0-9_$]/g, "_")} = () => ({ ok: true });\n`,
      );
      writeFileSync(statePath, JSON.stringify({ module: fix.module, imported: fix.from }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          'import * as mod from "./mod/provider.mjs";',
          `const EXPECTED = ${JSON.stringify(fix.to.replace(/[^A-Za-z0-9_$]/g, "_"))};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "const imported = String(state.imported || '').replace(/[^A-Za-z0-9_$]/g, '_');",
          "if (imported !== EXPECTED || typeof mod[imported] !== 'function') {",
          '  console.log(JSON.stringify({ status: 500, error: "missing_export" }));',
          "  process.exit(1);",
          "}",
          "mod[imported]();",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "move_import": {
      const fix = req.fix as MoveImportFix;
      const safeName = fix.name.replace(/[^A-Za-z0-9_$]/g, "_");
      mkdirSync(join(workDir, "mod"), { recursive: true });
      writeFileSync(join(workDir, "mod", "old.mjs"), "export const __removed = true;\n");
      writeFileSync(join(workDir, "mod", "new.mjs"), `export const ${safeName} = () => ({ ok: true });\n`);
      writeFileSync(statePath, JSON.stringify({ name: fix.name, module: fix.from_module }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          'import * as oldMod from "./mod/old.mjs";',
          'import * as newMod from "./mod/new.mjs";',
          `const TARGET_MOD = ${JSON.stringify(fix.to_module)};`,
          `const SYMBOL = ${JSON.stringify(safeName)};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "const src = state.module === TARGET_MOD ? newMod : oldMod;",
          "if (typeof src[SYMBOL] !== 'function') {",
          '  console.log(JSON.stringify({ status: 500, error: "moved_export" }));',
          "  process.exit(1);",
          "}",
          "src[SYMBOL]();",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "rename_symbol": {
      const fix = req.fix as RenameSymbolFix;
      writeFileSync(statePath, JSON.stringify({ symbol: fix.from }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const EXPECTED = ${JSON.stringify(fix.to)};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "if (state.symbol !== EXPECTED) {",
          '  console.log(JSON.stringify({ status: 500, error: "symbol_not_found" }));',
          "  process.exit(1);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "change_default": {
      const fix = req.fix as ChangeDefaultFix;
      writeFileSync(statePath, JSON.stringify({ explicit: false, options: {} }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const OPT = ${JSON.stringify(fix.option)};`,
          `const EXPECTED = ${JSON.stringify(fix.value)};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "if (!state.explicit || !Object.prototype.hasOwnProperty.call(state.options || {}, OPT) || state.options[OPT] !== EXPECTED) {",
          '  console.log(JSON.stringify({ status: 422, error: "default_changed" }));',
          "  process.exit(1);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "min_version": {
      const fix = req.fix as MinVersionFix;
      writeFileSync(statePath, JSON.stringify({ target: fix.target, name: fix.name, version: "0.0.0" }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const MIN = ${JSON.stringify(fix.version)};`,
          "const parseVer = (v) => String(v).split('.').map((n) => Number(n) || 0);",
          "const gte = (a, b) => { const pa = parseVer(a), pb = parseVer(b); for (let i = 0; i < 3; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d !== 0) return d > 0; } return true; };",
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "if (!gte(state.version, MIN)) {",
          '  console.log(JSON.stringify({ status: 400, error: "version_too_low" }));',
          "  process.exit(2);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "config_key": {
      const fix = req.fix as ConfigKeyFix;
      const cfgPath = safePathWithin(workDir, fix.file);
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ [fix.from]: "configured" }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const CFG_REL = ${JSON.stringify(fix.file.replace(/^\.\//, ""))};`,
          `const OLD_KEY = ${JSON.stringify(fix.from)};`,
          `const NEW_KEY = ${JSON.stringify(fix.to)};`,
          "const cfg = JSON.parse(readFileSync(CFG_REL, 'utf8'));",
          "if (Object.prototype.hasOwnProperty.call(cfg, OLD_KEY) || !Object.prototype.hasOwnProperty.call(cfg, NEW_KEY)) {",
          '  console.log(JSON.stringify({ status: 400, error: "invalid_config_key" }));',
          "  process.exit(2);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "make_async": {
      const fix = req.fix as MakeAsyncFix;
      writeFileSync(statePath, JSON.stringify({ symbol: fix.symbol, awaited: false }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const EXPECTED_SYM = ${JSON.stringify(fix.symbol)};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "if (state.symbol !== EXPECTED_SYM || state.awaited !== true) {",
          '  console.log(JSON.stringify({ status: 500, error: "unawaited_async_call" }));',
          "  process.exit(1);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "replace_chain": {
      const fix = req.fix as ReplaceChainFix;
      writeFileSync(statePath, JSON.stringify({ symbol: fix.from_symbol }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const EXPECTED = ${JSON.stringify(fix.to_symbol)};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "if (state.symbol !== EXPECTED) {",
          '  console.log(JSON.stringify({ status: 400, error: "deprecated_chain" }));',
          "  process.exit(2);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }

    case "move_response_field": {
      const fix = req.fix as MoveResponseFieldFix;
      writeFileSync(statePath, JSON.stringify({ symbol: fix.symbol, path: fix.from_path }, null, 2));
      writeFileSync(
        join(workDir, "verify.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          `const EXPECTED_SYM = ${JSON.stringify(fix.symbol)};`,
          `const EXPECTED_PATH = ${JSON.stringify(fix.to_path)};`,
          'const state = JSON.parse(readFileSync("./probe-state.json", "utf8"));',
          "if (state.symbol !== EXPECTED_SYM || state.path !== EXPECTED_PATH) {",
          '  console.log(JSON.stringify({ status: 500, error: "moved_response_field" }));',
          "  process.exit(1);",
          "}",
          "console.log(JSON.stringify({ status: 200 }));",
        ].join("\n"),
      );
      return;
    }
  }
}

/** Apply the typed fix deterministically inside `workDir`. */
export function applyTypedFixToDir(workDir: string, req: SandboxProbeRequest): void {
  const statePath = join(workDir, "probe-state.json");
  const hasState = existsSync(statePath);
  const state = hasState ? (JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>) : {};

  switch (req.kind) {
    case "rename_param": {
      const fix = req.fix as RenameParamFix;
      const params = { ...(state.params as Record<string, unknown>) };
      const val = params[fix.from];
      delete params[fix.from];
      params[fix.to] = val ?? "probe_value";
      writeFileSync(statePath, JSON.stringify({ ...state, params }, null, 2));
      return;
    }
    case "remove_param": {
      const fix = req.fix as RemoveParamFix;
      const params = { ...(state.params as Record<string, unknown>) };
      delete params[fix.param];
      writeFileSync(statePath, JSON.stringify({ ...state, params }, null, 2));
      return;
    }
    case "add_header": {
      const fix = req.fix as AddHeaderFix;
      const headers = { ...(state.headers as Record<string, unknown>) };
      headers[fix.header.toLowerCase()] = syntheticHeaderValue(fix.value_kind);
      writeFileSync(statePath, JSON.stringify({ ...state, headers }, null, 2));
      return;
    }
    case "rename_import": {
      const fix = req.fix as RenameImportFix;
      writeFileSync(statePath, JSON.stringify({ ...state, imported: fix.to }, null, 2));
      return;
    }
    case "move_import": {
      const fix = req.fix as MoveImportFix;
      writeFileSync(statePath, JSON.stringify({ ...state, module: fix.to_module }, null, 2));
      return;
    }
    case "rename_symbol": {
      const fix = req.fix as RenameSymbolFix;
      writeFileSync(statePath, JSON.stringify({ ...state, symbol: fix.to }, null, 2));
      return;
    }
    case "change_default": {
      const fix = req.fix as ChangeDefaultFix;
      const options = { ...(state.options as Record<string, unknown>), [fix.option]: fix.value };
      writeFileSync(statePath, JSON.stringify({ ...state, explicit: true, options }, null, 2));
      return;
    }
    case "min_version": {
      const fix = req.fix as MinVersionFix;
      writeFileSync(statePath, JSON.stringify({ ...state, version: fix.version }, null, 2));
      return;
    }
    case "config_key": {
      const fix = req.fix as ConfigKeyFix;
      const cfgPath = safePathWithin(workDir, fix.file);
      const raw = readFileSync(cfgPath, "utf8");
      const cfg = JSON.parse(raw) as Record<string, unknown>;
      const val = cfg[fix.from];
      delete cfg[fix.from];
      cfg[fix.to] = val ?? "configured";
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      return;
    }
    case "make_async": {
      const fix = req.fix as MakeAsyncFix;
      writeFileSync(statePath, JSON.stringify({ ...state, symbol: fix.symbol, awaited: fix.await_call === true }, null, 2));
      return;
    }
    case "replace_chain": {
      const fix = req.fix as ReplaceChainFix;
      writeFileSync(statePath, JSON.stringify({ ...state, symbol: fix.to_symbol }, null, 2));
      return;
    }
    case "move_response_field": {
      const fix = req.fix as MoveResponseFieldFix;
      writeFileSync(statePath, JSON.stringify({ ...state, symbol: fix.symbol, path: fix.to_path }, null, 2));
      return;
    }
  }
}

function findExternalFixtureDir(fixturesDir: string | undefined, req: SandboxProbeRequest): string | null {
  if (!fixturesDir) return null;
  const candidates = [join(fixturesDir, req.probe_id), join(fixturesDir, req.error_sig)];
  for (const dir of candidates) {
    if (existsSync(join(dir, "verify.mjs"))) return dir;
  }
  return null;
}

/**
 * Execute a sandbox probe in an isolated temporary directory with a stripped environment and strict timeout.
 * Verifies BOTH failure before the fix and pass after applying the typed fix.
 */
export async function executeSandboxProbe(req: SandboxProbeRequest, opts: ProbeRunOptions): Promise<ProbeResponse> {
  const started = performance.now();
  return withIsolatedTempDir(async (workDir) => {
    const extDir = findExternalFixtureDir(opts.fixturesDir, req);
    if (extDir) {
      cpSync(extDir, workDir, { recursive: true });
    } else {
      materializeBuiltinProbe(workDir, req);
    }

    const beforeRes = await runIsolatedCommand(process.execPath, ["verify.mjs"], workDir, {
      timeoutMs: opts.timeoutMs,
    });
    const before = resolveSubprocessOutcome(beforeRes);

    // Only apply and re-check if the failure actually reproduced before the fix;
    // still run after-check if external fixture expects it, or mark failed immediately.
    if (before.status < 400 && before.exitCode === 0) {
      return {
        probe_id: req.probe_id,
        passed: false,
        before_status: before.status,
        after_status: before.status,
        before_exit_code: before.exitCode,
        after_exit_code: before.exitCode,
        runner: opts.runnerId,
        duration_ms: Math.max(0, Math.round(performance.now() - started)),
      };
    }

    const customApply = join(workDir, "apply.mjs");
    if (extDir && existsSync(customApply)) {
      writeFileSync(join(workDir, "probe-request.json"), JSON.stringify(req, null, 2));
      const applyRes = await runIsolatedCommand(process.execPath, ["apply.mjs"], workDir, {
        timeoutMs: opts.timeoutMs,
      });
      if (applyRes.exitCode !== 0 || applyRes.timedOut) {
        const afterFail = resolveSubprocessOutcome(applyRes);
        return {
          probe_id: req.probe_id,
          passed: false,
          before_status: before.status,
          after_status: afterFail.status,
          before_exit_code: before.exitCode,
          after_exit_code: afterFail.exitCode,
          runner: opts.runnerId,
          duration_ms: Math.max(0, Math.round(performance.now() - started)),
        };
      }
    } else {
      applyTypedFixToDir(workDir, req);
    }

    const afterRes = await runIsolatedCommand(process.execPath, ["verify.mjs"], workDir, {
      timeoutMs: opts.timeoutMs,
    });
    const after = resolveSubprocessOutcome(afterRes);

    const beforeFailed = before.status >= 400 || before.exitCode !== 0;
    const afterPassed = after.status < SUCCESS_STATUS_LT && after.exitCode === 0;

    return {
      probe_id: req.probe_id,
      passed: beforeFailed && afterPassed,
      before_status: before.status,
      after_status: after.status,
      before_exit_code: before.exitCode,
      after_exit_code: after.exitCode,
      runner: opts.runnerId,
      duration_ms: Math.max(0, Math.round(performance.now() - started)),
    };
  });
}

export const SUPPORTED_FIX_KINDS: readonly FixKind[] = [
  "rename_param",
  "remove_param",
  "add_header",
  "rename_import",
  "move_import",
  "rename_symbol",
  "change_default",
  "min_version",
  "config_key",
  "make_async",
  "replace_chain",
  "move_response_field",
];
