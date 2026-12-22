#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkNoSecrets } from "@cm/client-core";
import {
  AGENT_TOKEN_RE,
  parseRoomId,
  PKCS8_PRIVKEY_RE,
  riskTierOf,
  type Fix,
  type FixKind,
  type PromotableTier,
} from "@cm/shared";
import { findPromptLeaks } from "./blind";
import { buildCuratedClaimForTask, LIFT_TASKS } from "./tasks";
import type { LiftTask } from "./types";

export type BenchmarkLanguage = "typescript" | "python" | "rust" | "go" | "cpp" | "cli";
export type BenchmarkSurface = "pkg" | "web" | "cli";
export type BenchmarkRegistry = "npm" | "pypi" | "crates" | "go" | "vcpkg" | "conan" | null;

export interface ExportedBenchmarkTaskRecord {
  id: string;
  language: BenchmarkLanguage;
  surface: BenchmarkSurface;
  registry: BenchmarkRegistry;
  company: string;
  sdk: string;
  title: string;
  room: string;
  doc_url: string;
  source_ref?: string;
  version_range: string;
  exact_version: string;
  prompt: string;
  stale_docs_context: string;
  starter_files: Readonly<Record<string, string>>;
  expected_error_message: string;
  error_sig: string;
  risk_tier: PromotableTier;
  reference_fix: {
    kind: FixKind;
    fix: Fix;
  };
}

const DATASET_CREDENTIAL_LEAK_RES: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
  PKCS8_PRIVKEY_RE,
  AGENT_TOKEN_RE,
  /"(?:privateKey|agentPrivateKey|orgPrivateKey)"/i,
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-(?:live|proj|ant)-[A-Za-z0-9_-]{16,}/,
  /\b(?:[rsp]k|whsec)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

export function assertDatasetRecordHasZeroSecrets(record: ExportedBenchmarkTaskRecord, taskId: string): void {
  const serialized = JSON.stringify(record);
  for (const re of DATASET_CREDENTIAL_LEAK_RES) {
    if (re.test(serialized)) {
      throw new Error(`SECURITY VIOLATION: exported dataset record ${taskId} matched credential pattern ${re}`);
    }
  }
}

export function inferTaskLanguage(task: LiftTask): BenchmarkLanguage {
  const files = task.starterFiles;
  if (task.room.startsWith("cli:")) return "cli";
  if (
    "src/main.cpp" in files ||
    "CMakeLists.txt" in files ||
    "vcpkg.json" in files ||
    "conanfile.txt" in files ||
    ".clang-tidy" in files ||
    task.room.startsWith("pkg:vcpkg/") ||
    task.room.startsWith("pkg:conan/") ||
    task.room.startsWith("web:en.cppreference.com/") ||
    task.room.startsWith("web:cmake.org/") ||
    task.room.startsWith("web:clang.llvm.org/") ||
    task.room.startsWith("web:docs.conan.io/")
  ) {
    return "cpp";
  }
  if (
    "src/main.go" in files ||
    "go.mod" in files ||
    task.room.startsWith("pkg:go/") ||
    task.room.startsWith("web:pkg.go.dev/")
  ) {
    return "go";
  }
  if (
    "src/main.rs" in files ||
    "Cargo.toml" in files ||
    task.room.startsWith("pkg:crates/") ||
    task.room.startsWith("web:docs.rs/")
  ) {
    return "rust";
  }
  if (
    "src/app.py" in files ||
    "pyproject.toml" in files ||
    "ruff.toml" in files ||
    "uv.toml" in files ||
    task.room.startsWith("pkg:pypi/")
  ) {
    return "python";
  }
  return "typescript";
}

export async function buildDatasetRecords(
  tasks: readonly LiftTask[] = LIFT_TASKS,
): Promise<ExportedBenchmarkTaskRecord[]> {
  const records: ExportedBenchmarkTaskRecord[] = [];
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]!;
    const parsedRoom = parseRoomId(task.room);
    if (!parsedRoom.ok) {
      throw new Error(`Invalid room ID on ${task.id}: ${task.room}`);
    }
    const surface: BenchmarkSurface = parsedRoom.value.surface;
    const registry: BenchmarkRegistry =
      parsedRoom.value.surface === "pkg"
        ? (parsedRoom.value.registry as Exclude<BenchmarkRegistry, null>)
        : null;

    const leaks = findPromptLeaks(task);
    if (leaks.length > 0) {
      throw new Error(`PROMPT LEAKAGE VIOLATION on ${task.id}: ${leaks.join(", ")}`);
    }
    const curated = await buildCuratedClaimForTask(task, i);
    const sortedStarterFiles: Record<string, string> = {};
    for (const key of Object.keys(task.starterFiles).sort()) {
      sortedStarterFiles[key] = task.starterFiles[key]!;
    }

    const record: ExportedBenchmarkTaskRecord = {
      id: task.id,
      language: inferTaskLanguage(task),
      surface,
      registry,
      company: task.company,
      sdk: task.sdk,
      title: task.title,
      room: task.room,
      doc_url: task.docUrl,
      ...(task.sourceRef ? { source_ref: task.sourceRef } : {}),
      version_range: task.versionRange,
      exact_version: task.exactVersion,
      prompt: task.prompt,
      stale_docs_context: task.staleDocsContext,
      starter_files: sortedStarterFiles,
      expected_error_message: task.errorMessage,
      error_sig: curated.entry.error_sig,
      risk_tier: riskTierOf(task.kind),
      reference_fix: {
        kind: task.kind,
        fix: curated.entry.fix,
      },
    };

    const entrySecretCheck = checkNoSecrets(curated.entry);
    if (!entrySecretCheck.ok) {
      throw new Error(`Secret scan failed on curated entry for ${task.id}: ${entrySecretCheck.error.message}`);
    }
    assertDatasetRecordHasZeroSecrets(record, task.id);
    records.push(record);
  }
  return records;
}

export async function exportBenchmarkDataset(outPath?: string): Promise<{
  outPath: string;
  count: number;
  byLanguage: Record<BenchmarkLanguage, number>;
}> {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const resolvedOut = outPath ? resolve(outPath) : resolve(pkgRoot, "dataset", "tasks-250.jsonl");
  const records = await buildDatasetRecords(LIFT_TASKS);

  const byLanguage: Record<BenchmarkLanguage, number> = {
    typescript: 0,
    python: 0,
    rust: 0,
    go: 0,
    cpp: 0,
    cli: 0,
  };
  for (const r of records) {
    byLanguage[r.language]++;
  }

  mkdirSync(dirname(resolvedOut), { recursive: true });
  const jsonl = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  writeFileSync(resolvedOut, jsonl, "utf8");

  return { outPath: resolvedOut, count: records.length, byLanguage };
}

const isMain =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const outIdx = process.argv.indexOf("--out");
  const customOut = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;
  exportBenchmarkDataset(customOut)
    .then(({ outPath, count, byLanguage }) => {
      console.log(
        `[cm-export-dataset] Wrote ${count} tasks to ${outPath} ` +
          `(typescript=${byLanguage.typescript}, python=${byLanguage.python}, rust=${byLanguage.rust}, go=${byLanguage.go}, cpp=${byLanguage.cpp}, cli=${byLanguage.cli})`,
      );
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
