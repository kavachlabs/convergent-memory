#!/usr/bin/env node
import { createSandboxServer, DEFAULT_PORT, DEFAULT_RUNNER_ID } from "./server";

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const port = parseIntEnv("PORT", parseIntEnv("SANDBOX_PORT", DEFAULT_PORT));
const host = process.env.HOST ?? "0.0.0.0";
const token = process.env.SANDBOX_TOKEN;
const runnerId = process.env.SANDBOX_RUNNER_ID ?? DEFAULT_RUNNER_ID;
const timeoutMs = parseIntEnv("SANDBOX_TIMEOUT_MS", 10_000);
const fixturesDir = process.env.SANDBOX_FIXTURES_DIR;

const handle = createSandboxServer({
  token,
  runnerId,
  timeoutMs,
  fixturesDir,
});

const info = await handle.listen(port, host);
const configured = Boolean(token?.trim());
console.log(
  JSON.stringify({
    event: "sandbox_runner_started",
    url: info.url,
    host: info.host,
    port: info.port,
    runner: runnerId,
    configured,
  }),
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await handle.close();
    process.exit(0);
  });
}
