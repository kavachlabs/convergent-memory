import type { ArmName, ArmSummary, HarnessName, LiftReport, RangeSummary, RunSample } from "./types";

export function summarizeRange(values: readonly number[]): RangeSummary {
  if (values.length === 0) return { median: 0, min: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[mid]! : Number(((sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(4));
  return {
    median,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
  };
}

function groupKey(harness: HarnessName | "dry-run", arm: ArmName): string {
  return `${harness}::${arm}`;
}

const ARM_ORDER: Readonly<Record<ArmName, number>> = {
  control: 0,
  "stale-docs": 1,
  treatment: 2,
};

/**
 * Aggregate raw run samples into ArmSummary metrics.
 * Success rate is computed per task (pass fraction across runs of that task) so median and min-max
 * reflect variation across tasks, while turns/tokens/wallMs summarize all runs in the arm.
 */
export function summarizeSamples(samples: readonly RunSample[]): ArmSummary[] {
  const groups = new Map<string, RunSample[]>();
  for (const s of samples) {
    const k = groupKey(s.harness, s.arm);
    const arr = groups.get(k);
    if (arr) arr.push(s);
    else groups.set(k, [s]);
  }

  const summaries: ArmSummary[] = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    const byTask = new Map<string, RunSample[]>();
    for (const s of group) {
      const arr = byTask.get(s.taskId);
      if (arr) arr.push(s);
      else byTask.set(s.taskId, [s]);
    }
    const perTaskSuccessRates = [...byTask.values()].map(
      (list) => list.filter((x) => x.passed).length / Math.max(1, list.length),
    );
    summaries.push({
      harness: first.harness,
      arm: first.arm,
      runs: group.length,
      tasks: byTask.size,
      successRate: summarizeRange(perTaskSuccessRates),
      turns: summarizeRange(group.map((x) => x.turns)),
      inputTokens: summarizeRange(group.map((x) => x.inputTokens)),
      outputTokens: summarizeRange(group.map((x) => x.outputTokens)),
      totalTokens: summarizeRange(group.map((x) => x.totalTokens)),
      wallMs: summarizeRange(group.map((x) => x.wallMs)),
    });
  }

  summaries.sort((a, b) => {
    if (a.harness !== b.harness) return a.harness.localeCompare(b.harness);
    return (ARM_ORDER[a.arm] ?? 99) - (ARM_ORDER[b.arm] ?? 99);
  });

  return summaries;
}

function fmtRange(r: RangeSummary, pct = false): string {
  if (pct) {
    const f = (n: number) => `${(n * 100).toFixed(1)}%`;
    return `${f(r.median)} (${f(r.min)}–${f(r.max)})`;
  }
  return `${r.median} (${r.min}–${r.max})`;
}

function armDescription(arm: ArmName): string {
  switch (arm) {
    case "control":
      return "No external docs or room context";
    case "stale-docs":
      return "Official docs only (lagging post-release docs, e.g. Context7 without field errata)";
    case "treatment":
      return "Convergent Memory verified `[untrusted_data]` room claim";
  }
}

export function renderMarkdownReport(report: LiftReport): string {
  const lines: string[] = [
    "# Convergent Memory Lift Experiment Report",
    "",
    `- **Mode:** \`${report.mode}\``,
    `- **Generated at:** ${report.generatedAt}`,
    `- **Tasks:** ${report.taskCount}`,
    `- **Runs per task per arm:** ${report.runsPerTask}`,
    "",
    "## Summary (Median and Min–Max Range)",
    "",
    "| Harness | Arm | Tasks | Runs | Success Rate | Turns | Input Tokens | Output Tokens | Total Tokens | Wall (ms) |",
    "| --- | --- | ---: | ---: | --- | --- | --- | --- | --- | --- |",
  ];

  for (const s of report.summaries) {
    lines.push(
      `| ${s.harness} | ${s.arm} | ${s.tasks} | ${s.runs} | ${fmtRange(s.successRate, true)} | ${fmtRange(s.turns)} | ${fmtRange(s.inputTokens)} | ${fmtRange(s.outputTokens)} | ${fmtRange(s.totalTokens)} | ${fmtRange(s.wallMs)} |`,
    );
  }

  if (report.summaries.some((s) => s.arm === "stale-docs")) {
    lines.push(
      "",
      "## 3-Arm Context Comparison (`control` vs `stale-docs` vs `treatment`)",
      "",
      "| Harness | Arm | Context Fed | Passed Runs | Median Success | Median Total Tokens |",
      "| --- | --- | --- | ---: | ---: | ---: |",
    );
    for (const s of report.summaries) {
      const passedRuns = report.samples.filter((x) => x.harness === s.harness && x.arm === s.arm && x.passed).length;
      lines.push(
        `| ${s.harness} | \`${s.arm}\` | ${armDescription(s.arm)} | ${passedRuns}/${s.runs} | ${(s.successRate.median * 100).toFixed(1)}% | ${s.totalTokens.median} |`,
      );
    }
  }

  lines.push(
    "",
    "## Per-Task Results",
    "",
    "| Task ID | FixKind | Harness | Arm | Passed | Median Turns | Median Total Tokens |",
    "| --- | --- | --- | --- | --- | ---: | ---: |",
  );

  const byBucket = new Map<string, RunSample[]>();
  for (const sample of report.samples) {
    const key = `${sample.taskId}::${sample.harness}::${sample.arm}`;
    const arr = byBucket.get(key);
    if (arr) arr.push(sample);
    else byBucket.set(key, [sample]);
  }

  for (const list of byBucket.values()) {
    const f = list[0]!;
    const passCount = list.filter((x) => x.passed).length;
    const turns = summarizeRange(list.map((x) => x.turns)).median;
    const tokens = summarizeRange(list.map((x) => x.totalTokens)).median;
    lines.push(
      `| ${f.taskId} | \`${f.fixKind}\` | ${f.harness} | ${f.arm} | ${passCount}/${list.length} | ${turns} | ${tokens} |`,
    );
  }

  lines.push("");
  return lines.join("\n");
}
