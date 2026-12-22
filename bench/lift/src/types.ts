import type { DigestEntry, Evidence, FixByKind, FixKind } from "@cm/shared";

export type HarnessName = "claude-code" | "codex" | "opencode" | "agy";
export type ArmName = "control" | "stale-docs" | "treatment";

export interface TaskVerificationResult {
  passed: boolean;
  exitCode: number;
  status: number;
  output: string;
  stderr?: string;
}

export interface LiftTask<K extends FixKind = FixKind> {
  id: string;
  company: string;
  sdk: string;
  title: string;
  room: string;
  docUrl: string;
  sourceRef?: string;
  versionRange: string;
  exactVersion: string;
  errorMessage: string;
  /** Lagging official-docs snippet (e.g. pre-migration docs served before upstream docs catch up). */
  staleDocsContext: string;
  kind: K;
  fix: FixByKind[K];
  evidence: Evidence;
  prompt: string;
  /** Starter project files written to the isolated task workspace. */
  starterFiles: Record<string, string>;
  /** Authoritative local deterministic child-process verifier (zero network, offline CI safe). */
  verify: (workDir: string) => Promise<TaskVerificationResult>;
}

export interface CuratedTaskClaim {
  task: LiftTask;
  entry: DigestEntry;
  renderedContext: string;
  capturedError: string;
}

export interface RunSample {
  taskId: string;
  fixKind: FixKind;
  harness: HarnessName | "dry-run";
  arm: ArmName;
  runIndex: number;
  passed: boolean;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  wallMs: number;
  error?: string;
}

export interface RangeSummary {
  median: number;
  min: number;
  max: number;
}

export interface ArmSummary {
  harness: HarnessName | "dry-run";
  arm: ArmName;
  runs: number;
  tasks: number;
  successRate: RangeSummary;
  turns: RangeSummary;
  inputTokens: RangeSummary;
  outputTokens: RangeSummary;
  totalTokens: RangeSummary;
  wallMs: RangeSummary;
}

export interface LiftReport {
  mode: "dry-run" | "live";
  generatedAt: string;
  taskCount: number;
  runsPerTask: number;
  summaries: ArmSummary[];
  samples: RunSample[];
}
