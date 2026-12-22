#!/usr/bin/env node
/**
 * Compiles verified raw benchmark outputs (`bench/lift/live-eval-*-250.json`, `dataset/tasks-250.jsonl`,
 * `seed-manifest.json`) and static assets (`src/*`) into a self-contained static blog site at `dist/`.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORT_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(REPORT_ROOT, "../..");
const LIFT_DIR = join(REPO_ROOT, "bench", "lift");
const SRC_DIR = join(REPORT_ROOT, "src");
const DIST_DIR = join(REPORT_ROOT, "dist");

function readJson(p) {
  return JSON.parse(readFileSync(p, "utf8"));
}

const MODELS = [
  {
    id: "claude-sonnet-5-6",
    label: "Claude Sonnet 5.6",
    shortLabel: "Sonnet 5.6",
    vendor: "Anthropic",
    rowLabel: "Anthropic · 5.6",
    barcodeLabel: "Anthropic 5.6",
    harness: "claude-code",
    harnessVersion: "2.1.354",
    priceInPerM: 2.0,
    priceOutPerM: 10.0,
    priceLabel: "$2.00/M in (sub)",
    color: "#d95b16",
    file: "live-eval-claude-sonnet-5.6-250.json",
  },
  {
    id: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    shortLabel: "Sonnet 5.5",
    vendor: "Anthropic",
    rowLabel: "Anthropic · 5.5",
    barcodeLabel: "Anthropic 5.5",
    harness: "claude-code",
    harnessVersion: "2.1.353",
    priceInPerM: 3.0,
    priceOutPerM: 15.0,
    priceLabel: "$3.00/M in (sub)",
    color: "#9a4618",
    file: "live-eval-claude-250.json",
  },
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2-Sol",
    shortLabel: "GPT-6.2-Sol",
    vendor: "OpenAI",
    rowLabel: "OpenAI",
    barcodeLabel: "OpenAI",
    harness: "codex",
    harnessVersion: "0.179.0",
    priceInPerM: 2.0,
    priceOutPerM: 10.0,
    priceLabel: "$2.00/M in (sub)",
    color: "#1f2937",
    file: "live-eval-gpt-6.2-sol-250.json",
  },
  {
    id: "gemini-helium-medium",
    label: "Gemini Helium (Medium)",
    shortLabel: "Helium",
    vendor: "Google",
    rowLabel: "Google",
    barcodeLabel: "Google",
    harness: "agy",
    harnessVersion: "1.6.1",
    priceInPerM: 0.3,
    priceOutPerM: 1.5,
    priceLabel: "AGY CLI",
    color: "#1b7a5c",
    file: "live-eval-agy-helium-250.json",
  },
  {
    id: "glm-5.3-flash",
    label: "GLM 5.3 Flash",
    shortLabel: "GLM 5.3 Flash",
    vendor: "Z.ai",
    rowLabel: "Z.ai",
    barcodeLabel: "Z.ai",
    harness: "opencode",
    harnessVersion: "1.19.0 · OpenRouter",
    priceInPerM: 0.042,
    priceOutPerM: 0.184,
    priceLabel: "$0.042/M in",
    color: "#2563a8",
    file: "live-eval-glm-5.3-flash-250.json",
  },
  {
    id: "deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash",
    shortLabel: "DeepSeek V4.1",
    vendor: "DeepSeek",
    rowLabel: "DeepSeek",
    barcodeLabel: "DeepSeek",
    harness: "opencode",
    harnessVersion: "1.19.0 · OpenRouter",
    priceInPerM: 0.05,
    priceOutPerM: 0.48,
    priceLabel: "$0.050/M in",
    color: "#7c3aed",
    file: "live-eval-deepseek-v4.1-flash-250.json",
  },
];

const HARD_POST_CUTOFF_IDS = new Set([
  "01-anthropic-temperature-removal",
  "03-prisma-8-take-to-limit",
  "13-supabase-cli-v3-local-default",
  "14-sentry-v11-span-streaming-default",
  "17-supabase-cli-v3-config-toml",
  "43-google-genai-python-module-move",
]);

const VERIFIER_NOTE_TASK_ID = "94-go-chi-v5-request-id-header";

function median(vals) {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : Number(((s[m - 1] + s[m]) / 2).toFixed(2));
}

function summarizeArm(samples, subsetIds) {
  const filtered = subsetIds ? samples.filter((s) => subsetIds.has(s.taskId)) : samples;
  const n = filtered.length;
  const passed = filtered.filter((s) => s.passed).length;
  const totalTokens = filtered.reduce((acc, s) => acc + (s.totalTokens || 0), 0);
  const totalInput = filtered.reduce((acc, s) => acc + (s.inputTokens || 0), 0);
  const totalOutput = filtered.reduce((acc, s) => acc + (s.outputTokens || 0), 0);
  const totalWallMs = filtered.reduce((acc, s) => acc + (s.wallMs || 0), 0);
  const medTokens = median(filtered.map((s) => s.totalTokens || 0));
  const medWallMs = median(filtered.map((s) => s.wallMs || 0));
  const medTurns = median(filtered.map((s) => s.turns || 1));
  return {
    n,
    passed,
    rate: n ? Number((passed / n).toFixed(4)) : 0,
    totalTokens,
    totalInput,
    totalOutput,
    totalWallMs,
    medTokens,
    medWallMs,
    medTurns,
  };
}

// 1. Load 250 tasks from tasks-250.jsonl
const jsonlPath = join(LIFT_DIR, "dataset", "tasks-250.jsonl");
const tasks250 = readFileSync(jsonlPath, "utf8")
  .trim()
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const taskById = new Map(tasks250.map((t) => [t.id, t]));

// 2. Load seed-manifest metadata
const seedManifest = readJson(join(LIFT_DIR, "seed-manifest.json"));

function binomLog(n, k) {
  let r = 0;
  for (let i = 1; i <= k; i++) r += Math.log(n - k + i) - Math.log(i);
  return r;
}

function mcnemarExact(samplesA, samplesB, subsetIds) {
  const mapA = new Map(samplesA.filter((s) => !subsetIds || subsetIds.has(s.taskId)).map((s) => [s.taskId, s.passed]));
  const mapB = new Map(samplesB.filter((s) => !subsetIds || subsetIds.has(s.taskId)).map((s) => [s.taskId, s.passed]));
  let b = 0; // A fail -> B pass
  let c = 0; // A pass -> B fail
  for (const [id, pA] of mapA.entries()) {
    if (!mapB.has(id)) continue;
    const pB = mapB.get(id);
    if (!pA && pB) b++;
    if (pA && !pB) c++;
  }
  const n = b + c;
  if (n === 0) return { gained: 0, lost: 0, pValue: 1 };
  const k = Math.min(b, c);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += Math.exp(binomLog(n, i) - n * Math.log(2));
  return { gained: b, lost: c, pValue: Math.min(1, 2 * tail) };
}

// 3. Load all 4 vendor 250-task evaluation reports
const rawByModel = MODELS.map((spec) => ({ spec, raw: readJson(join(LIFT_DIR, spec.file)) }));
const evaluatedTaskIds = tasks250.map((t) => t.id);

// Identify empirical Hard / Unmemorized slice: tasks where <= 1 of 4 vendors solved `control` unassisted.
const ctrlPassCountByTask = new Map(evaluatedTaskIds.map((id) => [id, 0]));
for (const { raw } of rawByModel) {
  for (const s of raw.samples) {
    if (s.arm === "control" && s.passed) {
      ctrlPassCountByTask.set(s.taskId, (ctrlPassCountByTask.get(s.taskId) || 0) + 1);
    }
  }
}
const all250Ids = new Set(evaluatedTaskIds);
const cpp50Ids = new Set(evaluatedTaskIds.filter((id) => taskById.get(id)?.language === "cpp"));
const hard47Ids = new Set(evaluatedTaskIds.filter((id) => (ctrlPassCountByTask.get(id) || 0) <= 1));
const nonTs161Ids = new Set(evaluatedTaskIds.filter((id) => taskById.get(id)?.language !== "typescript"));
const subsetSets = {
  all250: all250Ids,
  cpp50: cpp50Ids,
  hard47: hard47Ids,
  nonTs161: nonTs161Ids,
  hard6: HARD_POST_CUTOFF_IDS,
};

const modelReports = rawByModel.map(({ spec, raw }) => {
  const byArm = {
    control: raw.samples.filter((s) => s.arm === "control"),
    "stale-docs": raw.samples.filter((s) => s.arm === "stale-docs"),
    treatment: raw.samples.filter((s) => s.arm === "treatment"),
  };

  const subsets = {};
  for (const [k, idSet] of Object.entries(subsetSets)) {
    subsets[k] = {
      control: summarizeArm(byArm.control, idSet),
      "stale-docs": summarizeArm(byArm["stale-docs"], idSet),
      treatment: summarizeArm(byArm.treatment, idSet),
      mcnemarVsCtrl: mcnemarExact(byArm.control, byArm.treatment, idSet),
      mcnemarVsStale: mcnemarExact(byArm["stale-docs"], byArm.treatment, idSet),
    };
  }

  // Approximate OpenRouter/API dollar cost per arm (for visualization context)
  const estCostUsd = {};
  for (const arm of ["control", "stale-docs", "treatment"]) {
    const s = subsets.all250[arm];
    estCostUsd[arm] = Number(
      ((s.totalInput / 1e6) * spec.priceInPerM + (s.totalOutput / 1e6) * spec.priceOutPerM).toFixed(4),
    );
  }

  return {
    ...spec,
    generatedAt: raw.generatedAt,
    subsets,
    estCostUsd,
    samples: raw.samples.map((s) => ({
      taskId: s.taskId,
      fixKind: s.fixKind,
      arm: s.arm,
      passed: Boolean(s.passed),
      turns: s.turns,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      totalTokens: s.totalTokens,
      wallMs: s.wallMs,
      ...(s.error ? { error: s.error } : {}),
    })),
  };
});

// 4. Compute pooled 4-vendor aggregates across subsets
const pooled = {};
for (const [subsetKey, idSet] of Object.entries(subsetSets)) {
  pooled[subsetKey] = {};
  for (const arm of ["control", "stale-docs", "treatment"]) {
    let n = 0;
    let passed = 0;
    let totalTokens = 0;
    let totalInput = 0;
    let totalOutput = 0;
    let totalWallMs = 0;
    const allSamples = [];
    for (const m of modelReports) {
      const s = m.subsets[subsetKey][arm];
      n += s.n;
      passed += s.passed;
      totalTokens += s.totalTokens;
      totalInput += s.totalInput;
      totalOutput += s.totalOutput;
      totalWallMs += s.totalWallMs;
      allSamples.push(...m.samples.filter((x) => x.arm === arm && idSet.has(x.taskId)));
    }
    pooled[subsetKey][arm] = {
      n,
      passed,
      rate: n ? Number((passed / n).toFixed(4)) : 0,
      totalTokens,
      totalInput,
      totalOutput,
      totalWallMs,
      medTokens: median(allSamples.map((x) => x.totalTokens || 0)),
      medWallMs: median(allSamples.map((x) => x.wallMs || 0)),
      medTurns: median(allSamples.map((x) => x.turns || 1)),
    };
  }
  // Pooled discordant McNemar sums across all 4 vendors
  let gCtrl = 0, lCtrl = 0, gStale = 0, lStale = 0;
  for (const m of modelReports) {
    gCtrl += m.subsets[subsetKey].mcnemarVsCtrl.gained;
    lCtrl += m.subsets[subsetKey].mcnemarVsCtrl.lost;
    gStale += m.subsets[subsetKey].mcnemarVsStale.gained;
    lStale += m.subsets[subsetKey].mcnemarVsStale.lost;
  }
  const exactP = (b, c) => {
    const n = b + c;
    if (!n) return 1;
    const k = Math.min(b, c);
    let tail = 0;
    for (let i = 0; i <= k; i++) tail += Math.exp(binomLog(n, i) - n * Math.log(2));
    return Math.min(1, 2 * tail);
  };
  pooled[subsetKey].mcnemarVsCtrl = { gained: gCtrl, lost: lCtrl, pValue: exactP(gCtrl, lCtrl) };
  pooled[subsetKey].mcnemarVsStale = { gained: gStale, lost: lStale, pValue: exactP(gStale, lStale) };
}

// 5. Build 200-task matrix with per-model outcomes
const evaluatedTasks = evaluatedTaskIds.map((taskId) => {
  const t = taskById.get(taskId);
  const results = {};
  let ctrlPass = 0;
  let stalePass = 0;
  let treatPass = 0;
  for (const m of modelReports) {
    const byArm = {};
    for (const arm of ["control", "stale-docs", "treatment"]) {
      const sample = m.samples.find((s) => s.taskId === taskId && s.arm === arm);
      byArm[arm] = sample || null;
    }
    if (byArm.control?.passed) ctrlPass++;
    if (byArm["stale-docs"]?.passed) stalePass++;
    if (byArm.treatment?.passed) treatPass++;
    results[m.id] = byArm;
  }
  return {
    id: taskId,
    language: t.language,
    sdk: t.sdk,
    company: t.company,
    room: t.room,
    kind: t.reference_fix.kind,
    riskTier: t.risk_tier,
    isHardPostCutoff: HARD_POST_CUTOFF_IDS.has(taskId),
    isHardUnmemorized: ctrlPass <= 1,
    isVerifierNote: taskId === VERIFIER_NOTE_TASK_ID,
    title: t.title,
    prompt: t.prompt,
    ctrlPass,
    stalePass,
    treatPass,
    results,
  };
});

// 6. Ecosystem and FixKind distributions across all 250 tasks
const byLanguage = { typescript: 0, cpp: 0, python: 0, rust: 0, go: 0, cli: 0 };
const byFixKind = {};
const byTier = { 1: 0, 2: 0 };
for (const t of tasks250) {
  byLanguage[t.language] = (byLanguage[t.language] || 0) + 1;
  const k = t.reference_fix.kind;
  byFixKind[k] = (byFixKind[k] || 0) + 1;
  byTier[t.risk_tier] = (byTier[t.risk_tier] || 0) + 1;
}

const evaluatedSet = new Set(evaluatedTaskIds);
const evalSummaryByTask = new Map(
  evaluatedTasks.map((et) => [
    et.id,
    {
      ctrlPass: et.ctrlPass,
      stalePass: et.stalePass,
      treatPass: et.treatPass,
      isHardPostCutoff: et.isHardPostCutoff,
      isHardUnmemorized: et.isHardUnmemorized,
    },
  ]),
);

const catalogTasks = tasks250.map((t) => ({
  id: t.id,
  language: t.language,
  surface: t.surface,
  registry: t.registry,
  company: t.company,
  sdk: t.sdk,
  title: t.title,
  room: t.room,
  docUrl: t.doc_url,
  versionRange: t.version_range,
  exactVersion: t.exact_version,
  prompt: t.prompt,
  staleDocsContext: t.stale_docs_context,
  starterFiles: t.starter_files,
  expectedErrorMessage: t.expected_error_message,
  errorSig: t.error_sig,
  riskTier: t.risk_tier,
  referenceFix: t.reference_fix,
  evaluated: evaluatedSet.has(t.id),
  evalSummary: evalSummaryByTask.get(t.id) || null,
}));

const payload = {
  generatedAt: new Date().toISOString(),
  corpus: {
    totalTasks: tasks250.length,
    roomCount: seedManifest.room_count,
    signedClaimsVerified: seedManifest.total_signed_claims_verified,
    treeSize: seedManifest.task_count,
    byLanguage,
    byFixKind,
    byTier,
    nonTsCount: tasks250.length - byLanguage.typescript,
    nonTsPct: Number((((tasks250.length - byLanguage.typescript) / tasks250.length) * 100).toFixed(1)),
  },
  experiment: {
    taskCount: evaluatedTasks.length,
    vendorCount: modelReports.length,
    totalRuns: modelReports.reduce((a, m) => a + m.samples.length, 0),
    hardTaskIds: [...HARD_POST_CUTOFF_IDS],
    hardUnmemorizedCount: hard47Ids.size,
    cppTaskCount: cpp50Ids.size,
    verifierNoteTaskId: VERIFIER_NOTE_TASK_ID,
    models: modelReports,
    pooled,
    evaluatedTasks,
  },
  catalogTasks,
};

// Secret sanity check: ensure zero API keys or private keys ever enter dist/data.json.
const serialized = JSON.stringify(payload);
if (/sk-or-v1-|BEGIN PRIVATE KEY|ghp_|AIza/.test(serialized)) {
  throw new Error("SECURITY VIOLATION: secret pattern detected in built report payload");
}

mkdirSync(DIST_DIR, { recursive: true });
writeFileSync(join(DIST_DIR, "data.json"), serialized, "utf8");
copyFileSync(join(SRC_DIR, "index.html"), join(DIST_DIR, "index.html"));
copyFileSync(join(SRC_DIR, "styles.css"), join(DIST_DIR, "styles.css"));
copyFileSync(join(SRC_DIR, "app.js"), join(DIST_DIR, "app.js"));
copyFileSync(join(SRC_DIR, "kavachlabs-banner-dark.svg"), join(DIST_DIR, "kavachlabs-banner-dark.svg"));
copyFileSync(join(SRC_DIR, "kavachlabs-mark.svg"), join(DIST_DIR, "favicon.svg"));
copyFileSync(join(SRC_DIR, "og-convergent-memory-bench.png"), join(DIST_DIR, "og-convergent-memory-bench.png"));

console.log(
  `[bench-report] Built static blog at ${DIST_DIR} (${tasks250.length} catalog tasks, ${payload.experiment.totalRuns} live runs across ${modelReports.length} vendors, data.json=${(Buffer.byteLength(serialized) / 1024).toFixed(1)} KiB)`,
);
