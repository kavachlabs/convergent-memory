import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TaskVerificationResult } from "./types";

/**
 * Execute an authoritative verification script in an isolated Node 22 child process.
 * Zero network access; captures verbatim stdout and stderr.
 */
export function runNodeScript(workDir: string, code: string): Promise<TaskVerificationResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({
        passed: false,
        exitCode: 124,
        status: 504,
        output: "verification timed out",
        stderr: "verification timed out",
      });
    }, 5_000);
    child.on("close", (codeNum) => {
      clearTimeout(timer);
      const exitCode = codeNum ?? 1;
      const cleanOut = stdout.trim();
      const cleanErr = stderr.trim();
      const output = [cleanOut, cleanErr].filter(Boolean).join("\n");
      resolve({
        passed: exitCode === 0,
        exitCode,
        status: exitCode === 0 ? 200 : exitCode === 2 ? 400 : 500,
        output,
        stderr: cleanErr,
      });
    });
  });
}

/**
 * Build a child-process ESM verifier that imports `./src/app.mjs` and runs `mod.run(createMockClient())`.
 */
export function makeAppVerifier(mockFactoryCode: string): (workDir: string) => Promise<TaskVerificationResult> {
  return (workDir) =>
    runNodeScript(
      workDir,
      [
        'import { pathToFileURL } from "node:url";',
        'import { resolve } from "node:path";',
        mockFactoryCode,
        "try {",
        '  const mod = await import(pathToFileURL(resolve("./src/app.mjs")).href + "?t=" + Date.now());',
        "  const res = await mod.run(createMockClient());",
        '  if (!res || res.ok !== true) { console.error("Unexpected result:", res); process.exit(2); }',
        '  console.log("PASS", JSON.stringify(res));',
        "} catch (err) {",
        "  if (err instanceof Error) {",
        "    const msg = err.message;",
        "    const formatted =",
        '      msg.startsWith(err.name + ":") || /^[1-5]\\d\\d\\b/.test(msg) || /^[A-Z][A-Za-z0-9_]*Error:/.test(msg)',
        "        ? msg",
        '        : `${err.name}: ${msg}`;',
        "    console.error(formatted);",
        "  } else {",
        "    console.error(String(err));",
        "  }",
        "  const st = err && typeof err === 'object' && 'status' in err ? Number(err.status) : 500;",
        "  process.exit(st >= 400 && st < 500 ? 2 : 1);",
        "}",
      ].join("\n"),
    );
}

/**
 * Build a child-process file/AST/config verifier that reads `relFile` inside a spawned Node 22 process
 * and runs `checkBodyCode` (with `text` bound to the UTF-8 contents of `relFile`).
 * `checkBodyCode` should throw or call `fail(msg, exitCode)` when invalid, and return/finish cleanly on pass.
 */
export function makeChildFileVerifier(
  relFile: string,
  checkBodyCode: string,
): (workDir: string) => Promise<TaskVerificationResult> {
  return (workDir) =>
    runNodeScript(
      workDir,
      [
        'import { readFileSync } from "node:fs";',
        'import { resolve } from "node:path";',
        "function parseSemverTuple(v) {",
        '  const clean = String(v).replace(/^[^0-9]*/, "");',
        '  const parts = clean.split(".").map((n) => Number.parseInt(n, 10) || 0);',
        "  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];",
        "}",
        "function gteSemver(actual, min) {",
        "  const a = parseSemverTuple(actual);",
        "  const b = parseSemverTuple(min);",
        "  for (let i = 0; i < 3; i++) {",
        "    if (a[i] !== b[i]) return a[i] > b[i];",
        "  }",
        "  return true;",
        "}",
        "function fail(msg, exitCode = 2) {",
        "  console.error(msg);",
        "  process.exit(exitCode);",
        "}",
        `const text = readFileSync(resolve(${JSON.stringify(relFile)}), "utf8");`,
        checkBodyCode,
        'console.log("PASS");',
      ].join("\n"),
    );
}

function runProcess(
  cmd: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolveDone) => {
    const child = spawn(cmd, [...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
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
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveDone({ exitCode: 127, stdout, stderr: stderr + err.message, timedOut });
    });
    child.on("close", (codeNum) => {
      clearTimeout(timer);
      resolveDone({ exitCode: codeNum ?? 1, stdout, stderr, timedOut });
    });
  });
}

/**
 * Real C++23 compiler + execution verifier (`clang++ -std=c++23`).
 * Verifier-only mock headers live in a fresh temp directory OUTSIDE `workDir` during verification
 * so agents can never peek at headers during evaluation (`0` spoilers).
 */
export function makeCppVerifier(
  mockHeaders: Readonly<Record<string, string>>,
  driverCpp?: string,
): (workDir: string) => Promise<TaskVerificationResult> {
  return async (workDir) => {
    const scratch = mkdtempSync(join(tmpdir(), "cm-cpp-verify-"));
    try {
      const incDir = join(scratch, "include");
      mkdirSync(incDir, { recursive: true });
      for (const [relHeader, body] of Object.entries(mockHeaders)) {
        const absHeader = join(incDir, relHeader);
        mkdirSync(dirname(absHeader), { recursive: true });
        writeFileSync(absHeader, body, "utf8");
      }

      const mainRel = "src/main.cpp";
      const outBin = join(scratch, "verify_bin");
      const sources = [mainRel];
      if (driverCpp) {
        const driverPath = join(scratch, "verify_driver.cpp");
        writeFileSync(driverPath, driverCpp, "utf8");
        sources.push(driverPath);
      }

      const cxx = process.env.CM_CXX || "clang++";
      const comp = await runProcess(
        cxx,
        [
          "-std=c++23",
          "-O0",
          `-I${incDir}`,
          ...sources,
          "-o",
          outBin,
        ],
        workDir,
        15_000,
      );
      if (comp.timedOut) {
        return {
          passed: false,
          exitCode: 124,
          status: 504,
          output: "C++ compilation timed out",
          stderr: "C++ compilation timed out",
        };
      }
      if (comp.exitCode !== 0) {
        const rawErr = (comp.stderr || comp.stdout).trim();
        const sanitizedLines = rawErr
          .split(/\r?\n/)
          .map((l) => l.split(scratch + "/").join("").trim())
          .filter(Boolean);
        const errorLines = sanitizedLines.filter((l) => /:\s*(?:fatal\s+)?error:/i.test(l));
        const errText = (errorLines.length > 0 ? errorLines.slice(0, 1) : sanitizedLines.slice(0, 1)).join("\n");
        return {
          passed: false,
          exitCode: 2,
          status: 400,
          output: errText,
          stderr: errText,
        };
      }

      const execRes = await runProcess(outBin, [], workDir, 5_000);
      if (execRes.timedOut) {
        return {
          passed: false,
          exitCode: 124,
          status: 504,
          output: "C++ binary timed out",
          stderr: "C++ binary timed out",
        };
      }
      const cleanOut = execRes.stdout.trim();
      const cleanErr = execRes.stderr.trim();
      const output = [cleanOut, cleanErr].filter(Boolean).join("\n");
      return {
        passed: execRes.exitCode === 0,
        exitCode: execRes.exitCode,
        status: execRes.exitCode === 0 ? 200 : execRes.exitCode === 2 ? 400 : 500,
        output,
        stderr: cleanErr,
      };
    } finally {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  };
}
