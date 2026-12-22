#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { runDryExperiment, runLiveExperiment } from "./runner";
import { renderMarkdownReport } from "./stats";
import type { ArmName, HarnessName, LiftReport } from "./types";

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function splitCsv(v: string | undefined): string[] | undefined {
  if (!v) return undefined;
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function emitOutFile(report: LiftReport, outFile: string | undefined): void {
  if (!outFile) return;
  const abs = resolve(outFile);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

const args = process.argv.slice(2);
const live = args.includes("--live");
const outDir = argValue(args, "--out-dir");
const outFile = argValue(args, "--out-file");
const taskIds = splitCsv(argValue(args, "--tasks"));
const arms = splitCsv(argValue(args, "--arms")) as ArmName[] | undefined;
const jsonOnly = args.includes("--json");

if (!live) {
  const report = await runDryExperiment({ taskIds, arms, outDir });
  emitOutFile(report, outFile);
  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderMarkdownReport(report));
  }
} else {
  const harnesses = splitCsv(argValue(args, "--harnesses")) as HarnessName[] | undefined;
  const runsRaw = argValue(args, "--runs");
  const runs = runsRaw ? Number.parseInt(runsRaw, 10) : 10;
  const timeoutRaw = argValue(args, "--timeout-ms");
  const timeoutMs = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : undefined;
  const concurrencyRaw = argValue(args, "--concurrency");
  const concurrency = concurrencyRaw ? Number.parseInt(concurrencyRaw, 10) : undefined;
  const model = argValue(args, "--model");
  const mcpConfigPath = argValue(args, "--mcp-config");
  const checkpointPath = argValue(args, "--checkpoint");

  const report = await runLiveExperiment({
    harnesses,
    arms,
    runs,
    taskIds,
    mcpConfigPath,
    model,
    concurrency,
    timeoutMs,
    outDir,
    checkpointPath,
  });
  emitOutFile(report, outFile);
  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderMarkdownReport(report));
  }
}
