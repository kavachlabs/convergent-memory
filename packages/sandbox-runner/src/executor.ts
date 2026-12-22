import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

export interface SubprocessResult {
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface SubprocessOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  args?: string[];
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

/** Build a strictly stripped environment for child probe execution (never leaks host secrets). */
export function buildStrippedEnv(workDir: string): Record<string, string> {
  const execDir = dirname(process.execPath);
  return {
    PATH: [execDir, "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter),
    HOME: workDir,
    TMPDIR: workDir,
    TEMP: workDir,
    NODE_NO_WARNINGS: "1",
    NO_COLOR: "1",
  };
}

/** Create an isolated temporary directory, run `fn(workDir)`, and always remove it afterwards. */
export async function withIsolatedTempDir<T>(fn: (workDir: string) => Promise<T>): Promise<T> {
  const workDir = mkdtempSync(join(tmpdir(), "cm-sandbox-"));
  try {
    return await fn(workDir);
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup in finally; never mask the probe result.
    }
  }
}

/** Execute a command inside `workDir` with a stripped environment and strict timeout. */
export function runIsolatedCommand(
  command: string,
  args: readonly string[],
  workDir: string,
  opts: SubprocessOptions = {},
): Promise<SubprocessResult> {
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const started = performance.now();

  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      cwd: workDir,
      env: buildStrippedEnv(workDir),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });

    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, 250);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes < maxBytes) {
        const slice = chunk.subarray(0, maxBytes - outBytes);
        stdout += slice.toString("utf8");
        outBytes += slice.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes < maxBytes) {
        const slice = chunk.subarray(0, maxBytes - errBytes);
        stderr += slice.toString("utf8");
        errBytes += slice.length;
      }
    });

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        exitCode: timedOut ? 124 : code,
        timedOut,
        stdout,
        stderr,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
      });
    };

    child.on("error", (err) => {
      stderr += err.message;
      finish(127);
    });

    child.on("close", (code) => {
      finish(code ?? 1);
    });
  });
}
