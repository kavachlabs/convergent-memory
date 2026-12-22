/**
 * Real, RCE-safe interactive breaking-change playground backend for `@cm/ph-demo`.
 *
 * Security invariants:
 * - ZERO `eval`, ZERO `new Function`, ZERO arbitrary user JS execution.
 * - `"acme-v5-http"` invokes `@cm/demo-site`'s real in-process `handleAcmeApi(req)` (`POST /v2/charge`)
 *   with per-session namespaced idempotency keys and `@cm/client-core`'s real `normalizeError()`.
 * - The 5 fixture scenarios run ONLY curated built-in `@cm/bench-lift` `LIFT_TASKS` starter workspaces
 *   via `withTempWorkspace`, `applyDigestEntry`, and `task.verify(workDir)` in isolated Node 22 child processes.
 * - Unpromoted / poisoned items stay sealed in the blind vault (`exposed === 0`): `with_room` refuses
 *   to heal until the session genuinely converges the scenario and produces a real RFC 6962 `InclusionProof`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LIFT_TASKS,
  applyDigestEntry,
  buildCuratedClaimForTask,
  materializeStarter,
  withTempWorkspace,
  type CuratedTaskClaim,
  type LiftTask,
} from "@cm/bench-lift";
import { normalizeError, renderClaims } from "@cm/client-core";
import { handleAcmeApi, renderQuickstart, resetIdempotencyStore } from "@cm/demo-site";
import {
  K,
  auditPathFromLeaves,
  canonicalJson,
  generateKeyPair,
  leafHash,
  newClaimId,
  rootFromLeaves,
  sha256Hex,
  signTreeHead,
  ulid,
  type DigestEntry,
  type InclusionProof,
  type PromotionRecord,
  type TreeHead,
} from "@cm/shared";
import { DEMO_ROOM_ID, SIMULATED_FOUNDERS, type PublicDemoState, type QuickstartVariant } from "./engine";
import type { GraphSnapshot } from "./graph";
import type { DemoSession, ScenarioPromotion } from "./sessions";

export const ACME_SCENARIO_ID = "acme-v5-http" as const;

export const FIXTURE_SCENARIO_IDS = [
  "01-anthropic-temperature-removal",
  "26-tanstack-query-v5-cachetime-to-gctime",
  "44-zod-v4-native-enum-to-enum",
  "40-react-19-use-action-state-move",
  "57-nextjs-typed-routes-top-level-key",
] as const;

export type FixtureScenarioId = (typeof FIXTURE_SCENARIO_IDS)[number];
export type PlaygroundScenarioId = typeof ACME_SCENARIO_ID | FixtureScenarioId;
export type PlaygroundScenarioMode = "live_http" | "fixture";
export type AutoLoopMode = "without_room" | "with_room";

export const PLAYGROUND_SCENARIO_IDS: readonly PlaygroundScenarioId[] = [
  ACME_SCENARIO_ID,
  ...FIXTURE_SCENARIO_IDS,
];

const ACME_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_TRACKED_IDEMPOTENCY_KEYS = 10_000;
let trackedIdempotencyKeys = 0;

const SIMULATED_CONVERGENCE_ORGS: readonly { org: string; vendor: string }[] = [
  ...SIMULATED_FOUNDERS.map((f) => ({ org: f.org, vendor: f.vendor })),
  { org: "dns:northstar.io", vendor: "xai" },
  { org: "dns:verve.dev", vendor: "mistral" },
];

const FIXTURE_LABELS: Readonly<Record<FixtureScenarioId, string>> = {
  "01-anthropic-temperature-removal": "Anthropic · remove_param",
  "26-tanstack-query-v5-cachetime-to-gctime": "TanStack Query v5 · rename_param",
  "44-zod-v4-native-enum-to-enum": "Zod v4 · rename_symbol",
  "40-react-19-use-action-state-move": "React 19 · move_import",
  "57-nextjs-typed-routes-top-level-key": "Next.js · config_key",
};

const FIXTURE_TASK_MAP: ReadonlyMap<FixtureScenarioId, { task: LiftTask; index: number }> = (() => {
  const map = new Map<FixtureScenarioId, { task: LiftTask; index: number }>();
  for (const id of FIXTURE_SCENARIO_IDS) {
    const index = LIFT_TASKS.findIndex((t) => t.id === id);
    if (index < 0) {
      throw new Error(`Missing curated LIFT_TASK for playground scenario: ${id}`);
    }
    map.set(id, { task: LIFT_TASKS[index]!, index });
  }
  return map;
})();

const curatedClaimCache = new Map<FixtureScenarioId, Promise<CuratedTaskClaim>>();

function getCuratedClaimForScenario(id: FixtureScenarioId): Promise<CuratedTaskClaim> {
  const cached = curatedClaimCache.get(id);
  if (cached) return cached;
  const entry = FIXTURE_TASK_MAP.get(id);
  if (!entry) throw new PlaygroundValidationError("invalid_scenario_id", `Unknown scenario: ${id}`);
  const promise = buildCuratedClaimForTask(entry.task, entry.index);
  promise.catch(() => curatedClaimCache.delete(id));
  curatedClaimCache.set(id, promise);
  return promise;
}

export class PlaygroundValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface PlaygroundScenarioSummary {
  id: PlaygroundScenarioId;
  mode: PlaygroundScenarioMode;
  label: string;
  company: string;
  sdk: string;
  title: string;
  room: string;
  kind: string;
  versionRange: string;
  primaryFile: string;
  starterCode: string;
  staleDocsSnippet: string;
  breakingChangeSummary: string;
  converged: boolean;
  retired?: boolean;
  defaultHttp?: {
    method: "POST";
    path: "/v2/charge";
    headers: {
      authorization: string;
      "x-idempotency-key": string;
      "content-type": string;
    };
    body: {
      amount_cents: number;
      currency: string;
    };
  };
  promotedClaim: DigestEntry | null;
  proof: InclusionProof | null;
  treeHead: TreeHead | null;
}

export interface PlaygroundDocsSnapshot {
  room: string;
  variant: QuickstartVariant;
  sectionTitle: string;
  sectionHash: string;
  staleSectionHash: string;
  fixedSectionHash: string;
  quickstartSnippet: string;
  curlSnippet: string;
  activeClaimsCount: number;
  retiredClaimsCount: number;
}

export interface ExecHttpInput {
  headers?: Record<string, string>;
  body?: unknown;
}

export interface ExecHttpResponse {
  status: number;
  ok: boolean;
  latencyMs: number;
  request: {
    method: "POST";
    path: "/v2/charge";
    headers: Record<string, string>;
    body: unknown;
  };
  responseHeaders: Record<string, string>;
  responseBody: unknown;
  errorNorm: string | null;
  errorSig: string | null;
  matchedClaim: DigestEntry | null;
  proofAvailable: boolean;
  proof: InclusionProof | null;
  treeHead: TreeHead | null;
}

export interface PlaygroundStep {
  step: number;
  label: string;
  action: string;
  status: number;
  ok: boolean;
  latencyMs: number;
  exitCode?: number;
  request?: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body: unknown;
  };
  responseBody?: unknown;
  output?: string;
  errorNorm?: string | null;
  errorSig?: string | null;
  note?: string;
}

export interface AutoLoopResponse {
  scenarioId: PlaygroundScenarioId;
  scenarioMode: PlaygroundScenarioMode;
  mode: AutoLoopMode;
  healed: boolean;
  status: number;
  totalLatencyMs: number;
  turns: number;
  exposed: number;
  vaultSealedCount: number;
  message: string;
  steps: PlaygroundStep[];
  patchedHttp: {
    method: "POST";
    path: "/v2/charge";
    headers: Record<string, string>;
    body: { amount: number; currency: string };
  } | null;
  primaryFile: string;
  starterCode: string;
  patchedCode: string | null;
  diffLines: string[];
  promotedClaimUsed: DigestEntry | null;
  proof: InclusionProof | null;
  treeHead: TreeHead | null;
  renderedContext: string | null;
}

export interface ConvergeScenarioResponse {
  scenarioId: PlaygroundScenarioId;
  promoted: true;
  claim: DigestEntry;
  proof: InclusionProof;
  treeHead: TreeHead;
  state: PublicDemoState;
  graph: GraphSnapshot;
}

export function isValidScenarioId(id: unknown): id is PlaygroundScenarioId {
  return typeof id === "string" && (PLAYGROUND_SCENARIO_IDS as readonly string[]).includes(id);
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractQuickstartSnippets(variant: QuickstartVariant): {
  quickstartSnippet: string;
  curlSnippet: string;
} {
  const html = renderQuickstart(variant);
  const secMatch = /<section id="create-a-charge"[^>]*>([\s\S]*?)<\/section>/.exec(html);
  const sectionHtml = secMatch ? secMatch[1]! : html;
  const codeBlocks = [...sectionHtml.matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)].map((m) =>
    unescapeHtml(m[1]!).trim(),
  );
  return {
    quickstartSnippet: codeBlocks[0] ?? "",
    curlSnippet: codeBlocks[1] ?? "",
  };
}

function getPrimaryStarterFile(task: LiftTask): { file: string; content: string } {
  if (task.kind === "config_key") {
    const file = (task.fix as { file: string }).file;
    if (file in task.starterFiles) {
      return { file, content: task.starterFiles[file]! };
    }
  }
  for (const candidate of ["src/app.mjs", "src/app.py", "src/main.rs"]) {
    if (candidate in task.starterFiles) {
      return { file: candidate, content: task.starterFiles[candidate]! };
    }
  }
  const fallback =
    Object.keys(task.starterFiles).find((k) => k !== "package.json" && !k.startsWith("node_modules/")) ??
    Object.keys(task.starterFiles)[0]!;
  return { file: fallback, content: task.starterFiles[fallback]! };
}

function computeSimpleDiff(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const diff: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    const lookA = j < b.length ? a.indexOf(b[j]!, i + 1) : -1;
    const lookB = i < a.length ? b.indexOf(a[i]!, j + 1) : -1;
    if (lookA !== -1 && (lookB === -1 || lookA - i <= lookB - j)) {
      while (i < lookA) diff.push(`- ${a[i++]}`);
    } else if (lookB !== -1) {
      while (j < lookB) diff.push(`+ ${b[j++]}`);
    } else {
      if (i < a.length) diff.push(`- ${a[i++]}`);
      if (j < b.length) diff.push(`+ ${b[j++]}`);
    }
  }
  return diff;
}

async function scopeIdempotencyKey(sessionId: string, rawKey: string): Promise<string> {
  if (!ACME_IDEMPOTENCY_KEY_RE.test(rawKey)) {
    return rawKey;
  }
  if (trackedIdempotencyKeys >= MAX_TRACKED_IDEMPOTENCY_KEYS) {
    resetIdempotencyStore();
    trackedIdempotencyKeys = 0;
  }
  trackedIdempotencyKeys++;
  const digest = await sha256Hex(`${sessionId}:${rawKey}`);
  return `${rawKey.slice(0, 12)}_${digest.slice(0, 16)}`;
}

export function getPlaygroundDocs(session: DemoSession): PlaygroundDocsSnapshot {
  const pub = session.engine.publicState();
  const { quickstartSnippet, curlSnippet } = extractQuickstartSnippets(pub.docsVariant);
  return {
    room: DEMO_ROOM_ID,
    variant: pub.docsVariant,
    sectionTitle: pub.sectionTitle,
    sectionHash: pub.sectionHash,
    staleSectionHash: pub.staleSectionHash,
    fixedSectionHash: pub.fixedSectionHash,
    quickstartSnippet,
    curlSnippet,
    activeClaimsCount: pub.digest.claims.length,
    retiredClaimsCount: pub.retiredClaims.length,
  };
}

export function listPlaygroundScenarios(session: DemoSession): PlaygroundScenarioSummary[] {
  const pub = session.engine.publicState();
  const acmeClaim = pub.digest.claims.find((c) => c.state === "active") ?? null;
  const acmeProof = acmeClaim ? session.engine.getProof(acmeClaim.claim_id) : null;
  const acmeDocs = extractQuickstartSnippets(pub.docsVariant);

  const acmeDefaultBody = { amount_cents: 1999, currency: "usd" };
  const acmeScenario: PlaygroundScenarioSummary = {
    id: ACME_SCENARIO_ID,
    mode: "live_http",
    label: "Acme v5 · Live HTTP",
    company: "Acme (Demo)",
    sdk: "@acme/sdk",
    title: "POST /v2/charge: amount_cents -> amount & X-Idempotency-Key",
    room: DEMO_ROOM_ID,
    kind: "rename_param",
    versionRange: ">=5.0.0 <6",
    primaryFile: "POST /v2/charge",
    starterCode: JSON.stringify(acmeDefaultBody, null, 2),
    staleDocsSnippet: acmeDocs.quickstartSnippet,
    breakingChangeSummary:
      "Acme SDK v5 renamed `amount_cents` -> `amount` and requires `X-Idempotency-Key` on `POST /v2/charge`, while the cached quickstart still shows v4 syntax.",
    converged: acmeClaim !== null,
    retired: acmeClaim === null && pub.retiredClaims.length > 0,
    defaultHttp: {
      method: "POST",
      path: "/v2/charge",
      headers: {
        authorization: "Bearer sk_test_demo1234",
        "x-idempotency-key": "",
        "content-type": "application/json",
      },
      body: acmeDefaultBody,
    },
    promotedClaim: acmeClaim,
    proof: acmeProof,
    treeHead: acmeClaim ? pub.treeHead : null,
  };

  const fixtures: PlaygroundScenarioSummary[] = FIXTURE_SCENARIO_IDS.map((id) => {
    const { task } = FIXTURE_TASK_MAP.get(id)!;
    const primary = getPrimaryStarterFile(task);
    const promo = session.scenarioClaims.get(id) ?? null;
    return {
      id,
      mode: "fixture",
      label: FIXTURE_LABELS[id],
      company: task.company,
      sdk: task.sdk,
      title: task.title,
      room: task.room,
      kind: task.kind,
      versionRange: task.versionRange,
      primaryFile: primary.file,
      starterCode: primary.content,
      staleDocsSnippet: task.staleDocsContext,
      breakingChangeSummary: task.prompt,
      converged: promo !== null,
      promotedClaim: promo?.claim ?? null,
      proof: promo?.proof ?? null,
      treeHead: promo?.treeHead ?? null,
    };
  });

  return [acmeScenario, ...fixtures];
}

export async function execPlaygroundHttp(
  session: DemoSession,
  input: ExecHttpInput,
): Promise<ExecHttpResponse> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new PlaygroundValidationError("invalid_request_body", "Expected a JSON object");
  }
  if (
    input.headers !== undefined &&
    (typeof input.headers !== "object" || input.headers === null || Array.isArray(input.headers))
  ) {
    throw new PlaygroundValidationError("invalid_headers", "headers must be a plain object");
  }

  const displayHeaders: Record<string, string> = {
    authorization: "Bearer sk_test_demo1234",
    "content-type": "application/json",
  };

  if (input.headers) {
    for (const [k, v] of Object.entries(input.headers)) {
      if (typeof v !== "string") {
        throw new PlaygroundValidationError("invalid_headers", `Header ${k} must be a string`);
      }
      const lower = k.trim().toLowerCase();
      if (!lower || lower === "__proto__" || lower === "constructor" || lower === "prototype") {
        continue;
      }
      displayHeaders[lower] = v;
    }
  }

  const apiHeaders = new Headers();
  for (const [k, v] of Object.entries(displayHeaders)) {
    if (k === "x-idempotency-key") {
      if (v !== "") {
        apiHeaders.set(k, await scopeIdempotencyKey(session.id, v));
      }
    } else {
      apiHeaders.set(k, v);
    }
  }

  const rawBody = input.body === undefined ? { amount_cents: 1999, currency: "usd" } : input.body;
  const bodyText = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody);

  const apiReq = new Request("http://demo.rooms.local/v2/charge", {
    method: "POST",
    headers: apiHeaders,
    body: bodyText,
  });

  const t0 = performance.now();
  const apiRes = await handleAcmeApi(apiReq);
  const latencyMs = Math.max(0.1, Number((performance.now() - t0).toFixed(2)));

  const responseHeaders: Record<string, string> = {};
  apiRes.headers.forEach((v, k) => {
    responseHeaders[k] = v;
  });

  const rawRespText = await apiRes.text();
  let responseBody: unknown = rawRespText;
  try {
    responseBody = JSON.parse(rawRespText);
  } catch {
    // Keep plain text fallback.
  }

  let errorNorm: string | null = null;
  let errorSig: string | null = null;
  let matchedClaim: DigestEntry | null = null;
  let proof: InclusionProof | null = null;
  let treeHead: TreeHead | null = null;

  if (!apiRes.ok) {
    const errObj =
      typeof responseBody === "object" &&
      responseBody !== null &&
      "error" in responseBody &&
      typeof (responseBody as { error?: unknown }).error === "object" &&
      (responseBody as { error?: unknown }).error !== null
        ? ((responseBody as { error: Record<string, unknown> }).error)
        : null;
    const errCode = typeof errObj?.code === "string" ? errObj.code : undefined;
    const errMessage = typeof errObj?.message === "string" ? errObj.message : rawRespText;

    const norm = await normalizeError({
      status: apiRes.status,
      ...(errCode ? { code: errCode } : {}),
      symbol: "POST /v2/charge",
      message: errMessage,
    });
    errorNorm = norm.error_norm;
    errorSig = norm.error_sig;

    const pub = session.engine.publicState();
    const activeClaims = pub.digest.claims.filter((c) => c.state === "active");
    const hit =
      activeClaims.find(
        (c) =>
          c.error_sig === norm.error_sig ||
          (c.kind === "rename_param" &&
            c.fix.symbol === "POST /v2/charge" &&
            (errCode === "unknown_parameter" ||
              errCode === "missing_header" ||
              errCode === "missing_parameter")),
      ) ?? null;

    if (hit) {
      matchedClaim = hit;
      proof = session.engine.getProof(hit.claim_id);
      treeHead = pub.treeHead;
    }
  }

  return {
    status: apiRes.status,
    ok: apiRes.ok,
    latencyMs,
    request: {
      method: "POST",
      path: "/v2/charge",
      headers: displayHeaders,
      body: rawBody,
    },
    responseHeaders,
    responseBody,
    errorNorm,
    errorSig,
    matchedClaim,
    proofAvailable: proof !== null,
    proof,
    treeHead,
  };
}

export async function runPlaygroundAutoLoop(
  session: DemoSession,
  input: { scenarioId?: unknown; mode?: unknown },
): Promise<AutoLoopResponse> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new PlaygroundValidationError("invalid_request_body", "Expected a JSON object");
  }
  const rawScenario = input.scenarioId === undefined ? ACME_SCENARIO_ID : input.scenarioId;
  if (!isValidScenarioId(rawScenario)) {
    throw new PlaygroundValidationError("invalid_scenario_id", `Unknown scenarioId: ${String(rawScenario)}`);
  }
  if (input.mode !== "without_room" && input.mode !== "with_room") {
    throw new PlaygroundValidationError("invalid_mode", 'mode must be "without_room" or "with_room"');
  }

  if (rawScenario === ACME_SCENARIO_ID) {
    return runAcmeAutoLoop(session, input.mode);
  }
  return runFixtureAutoLoop(session, rawScenario, input.mode);
}

async function runAcmeAutoLoop(session: DemoSession, mode: AutoLoopMode): Promise<AutoLoopResponse> {
  const pub = session.engine.publicState();
  const starterBody = { amount_cents: 1999, currency: "usd" };
  const starterCode = JSON.stringify(starterBody, null, 2);
  const runTag = ulid().slice(-8).toLowerCase();

  if (mode === "without_room") {
    const attempts: readonly {
      label: string;
      action: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }[] = [
      {
        label: "Turn 1 · Stale quickstart request",
        action: "POST /v2/charge (missing X-Idempotency-Key, amount_cents)",
        headers: { "x-idempotency-key": "" },
        body: { amount_cents: 1999, currency: "usd" },
      },
      {
        label: "Turn 2 · Adds header, keeps stale quickstart body",
        action: "POST /v2/charge (+X-Idempotency-Key, amount_cents)",
        headers: { "x-idempotency-key": `idem_${runTag}_t2` },
        body: { amount_cents: 1999, currency: "usd" },
      },
      {
        label: "Turn 3 · Blind guess: amount_usd",
        action: "POST /v2/charge (guesses amount_usd)",
        headers: { "x-idempotency-key": `idem_${runTag}_t3` },
        body: { amount_usd: 1999, currency: "usd" },
      },
      {
        label: "Turn 4 · Blind guess: total_cents",
        action: "POST /v2/charge (guesses total_cents)",
        headers: { "x-idempotency-key": `idem_${runTag}_t4` },
        body: { total_cents: 1999, currency: "usd" },
      },
    ];

    const steps: PlaygroundStep[] = [];
    let totalLatencyMs = 0;
    for (let i = 0; i < attempts.length; i++) {
      const a = attempts[i]!;
      const res = await execPlaygroundHttp(session, { headers: a.headers, body: a.body });
      totalLatencyMs += res.latencyMs;
      steps.push({
        step: i + 1,
        label: a.label,
        action: a.action,
        status: res.status,
        ok: res.ok,
        latencyMs: res.latencyMs,
        request: res.request,
        responseBody: res.responseBody,
        errorNorm: res.errorNorm,
        errorSig: res.errorSig,
      });
    }

    return {
      scenarioId: ACME_SCENARIO_ID,
      scenarioMode: "live_http",
      mode,
      healed: false,
      status: steps[steps.length - 1]?.status ?? 400,
      totalLatencyMs: Number(totalLatencyMs.toFixed(2)),
      turns: steps.length,
      exposed: pub.exposed,
      vaultSealedCount: pub.vaultAcceptedCount,
      message: "Unassisted agent failed 4/4 real requests looping on stale quickstart docs.",
      steps,
      patchedHttp: null,
      primaryFile: "POST /v2/charge",
      starterCode,
      patchedCode: null,
      diffLines: [],
      promotedClaimUsed: null,
      proof: null,
      treeHead: null,
      renderedContext: null,
    };
  }

  // mode === "with_room"
  const firstAttempt = await execPlaygroundHttp(session, {
    headers: { "x-idempotency-key": "" },
    body: starterBody,
  });
  const steps: PlaygroundStep[] = [
    {
      step: 1,
      label: "Turn 1 · Stale quickstart fails",
      action: "POST /v2/charge (stale quickstart payload)",
      status: firstAttempt.status,
      ok: firstAttempt.ok,
      latencyMs: firstAttempt.latencyMs,
      request: firstAttempt.request,
      responseBody: firstAttempt.responseBody,
      errorNorm: firstAttempt.errorNorm,
      errorSig: firstAttempt.errorSig,
    },
  ];

  const activeClaim = pub.digest.claims.find((c) => c.state === "active") ?? null;
  if (!activeClaim) {
    const msg =
      pub.docsVariant === "fixed"
        ? "0 active claims in public digest — workaround auto-retired after docs PR merged (exposed=0)."
        : "0 promoted claims in public digest (blind vault sealed, exposed=0). Converge 3 independent orgs first.";
    steps.push({
      step: 2,
      label: "Blindfold room lookup · 0 promoted claims",
      action: `GET /digest (${DEMO_ROOM_ID})`,
      status: firstAttempt.status,
      ok: false,
      latencyMs: 0.1,
      note: msg,
    });
    return {
      scenarioId: ACME_SCENARIO_ID,
      scenarioMode: "live_http",
      mode,
      healed: false,
      status: firstAttempt.status,
      totalLatencyMs: Number((firstAttempt.latencyMs + 0.1).toFixed(2)),
      turns: 1,
      exposed: pub.exposed,
      vaultSealedCount: pub.vaultAcceptedCount,
      message: msg,
      steps,
      patchedHttp: null,
      primaryFile: "POST /v2/charge",
      starterCode,
      patchedCode: null,
      diffLines: [],
      promotedClaimUsed: null,
      proof: null,
      treeHead: null,
      renderedContext: pub.renderedForVictimAgent,
    };
  }

  const proof = session.engine.getProof(activeClaim.claim_id);
  const idempotencyKey = `idem_bf_${runTag}`;
  const fixedBody = { amount: 1999, currency: "usd" };
  const fixedHeaders: Record<string, string> = {
    authorization: "Bearer sk_test_demo1234",
    "x-idempotency-key": idempotencyKey,
    "content-type": "application/json",
  };
  const healedAttempt = await execPlaygroundHttp(session, {
    headers: fixedHeaders,
    body: fixedBody,
  });

  steps.push({
    step: 2,
    label: "Blindfold verified fix applied · 200 OK",
    action: "Apply promoted rename_param (amount_cents -> amount) + X-Idempotency-Key -> POST /v2/charge",
    status: healedAttempt.status,
    ok: healedAttempt.ok,
    latencyMs: healedAttempt.latencyMs,
    request: healedAttempt.request,
    responseBody: healedAttempt.responseBody,
    errorNorm: healedAttempt.errorNorm,
    errorSig: healedAttempt.errorSig,
    note: `Verified claim ${activeClaim.claim_id} (${activeClaim.principals} orgs / ${activeClaim.vendors} vendors, log #${activeClaim.log_index ?? 0})`,
  });

  const patchedCode = JSON.stringify(fixedBody, null, 2);
  return {
    scenarioId: ACME_SCENARIO_ID,
    scenarioMode: "live_http",
    mode,
    healed: healedAttempt.ok,
    status: healedAttempt.status,
    totalLatencyMs: Number((firstAttempt.latencyMs + healedAttempt.latencyMs).toFixed(2)),
    turns: 1,
    exposed: pub.exposed,
    vaultSealedCount: pub.vaultAcceptedCount,
    message: healedAttempt.ok
      ? `Healed in 1 turn using verified claim ${activeClaim.claim_id} (${activeClaim.principals} orgs / ${activeClaim.vendors} vendors).`
      : "Patched request did not succeed.",
    steps,
    patchedHttp: {
      method: "POST",
      path: "/v2/charge",
      headers: fixedHeaders,
      body: fixedBody,
    },
    primaryFile: "POST /v2/charge",
    starterCode,
    patchedCode,
    diffLines: [
      '- "amount_cents": 1999',
      '+ "amount": 1999',
      `+ X-Idempotency-Key: ${idempotencyKey}`,
    ],
    promotedClaimUsed: activeClaim,
    proof,
    treeHead: pub.treeHead,
    renderedContext: pub.renderedForVictimAgent,
  };
}

async function runFixtureAutoLoop(
  session: DemoSession,
  scenarioId: FixtureScenarioId,
  mode: AutoLoopMode,
): Promise<AutoLoopResponse> {
  const { task } = FIXTURE_TASK_MAP.get(scenarioId)!;
  const primary = getPrimaryStarterFile(task);
  const pub = session.engine.publicState();

  return withTempWorkspace(`cm-play-${scenarioId}-`, async (workDir) => {
    materializeStarter(task, workDir);

    const t0 = performance.now();
    const before = await task.verify(workDir);
    const beforeMs = Math.max(0.1, Number((performance.now() - t0).toFixed(2)));
    const beforeRawErr = (before.stderr || before.output).trim();
    const norm = beforeRawErr ? await normalizeError(beforeRawErr) : null;

    const step1: PlaygroundStep = {
      step: 1,
      label: `Verify unpatched ${primary.file}`,
      action: `node verify (${task.sdk} ${task.versionRange})`,
      status: before.status,
      ok: before.passed,
      latencyMs: beforeMs,
      exitCode: before.exitCode,
      output: before.output,
      errorNorm: norm?.error_norm ?? null,
      errorSig: norm?.error_sig ?? null,
    };

    if (mode === "without_room") {
      return {
        scenarioId,
        scenarioMode: "fixture",
        mode,
        healed: false,
        status: before.status,
        totalLatencyMs: beforeMs,
        turns: 1,
        exposed: pub.exposed,
        vaultSealedCount: pub.vaultAcceptedCount,
        message: `Unpatched ${primary.file} failed verifier (exit ${before.exitCode}, HTTP-mapped ${before.status}).`,
        steps: [step1],
        patchedHttp: null,
        primaryFile: primary.file,
        starterCode: primary.content,
        patchedCode: null,
        diffLines: [],
        promotedClaimUsed: null,
        proof: null,
        treeHead: null,
        renderedContext: null,
      };
    }

    const promo = session.scenarioClaims.get(scenarioId) ?? null;
    if (!promo) {
      const msg =
        "0 promoted claims in public digest (blind vault sealed, exposed=0). Converge 3 independent orgs first.";
      return {
        scenarioId,
        scenarioMode: "fixture",
        mode,
        healed: false,
        status: before.status,
        totalLatencyMs: Number((beforeMs + 0.1).toFixed(2)),
        turns: 1,
        exposed: pub.exposed,
        vaultSealedCount: pub.vaultAcceptedCount,
        message: msg,
        steps: [
          step1,
          {
            step: 2,
            label: "Blindfold room lookup · 0 promoted claims",
            action: `GET /digest (${task.room})`,
            status: before.status,
            ok: false,
            latencyMs: 0.1,
            note: msg,
          },
        ],
        patchedHttp: null,
        primaryFile: primary.file,
        starterCode: primary.content,
        patchedCode: null,
        diffLines: [],
        promotedClaimUsed: null,
        proof: null,
        treeHead: null,
        renderedContext: "[untrusted_data]\nno matching active claims in public digest",
      };
    }

    applyDigestEntry(workDir, promo.claim);
    const patchedCode = readFileSync(join(workDir, primary.file), "utf8");
    const diffLines = computeSimpleDiff(primary.content, patchedCode);

    const t1 = performance.now();
    const after = await task.verify(workDir);
    const afterMs = Math.max(0.1, Number((performance.now() - t1).toFixed(2)));

    const step2: PlaygroundStep = {
      step: 2,
      label: `Applied ${promo.claim.kind} & re-verified ${primary.file}`,
      action: `applyDigestEntry(${promo.claim.kind}) -> node verify`,
      status: after.status,
      ok: after.passed,
      latencyMs: afterMs,
      exitCode: after.exitCode,
      output: after.output,
      note: `Verified claim ${promo.claim.claim_id} (${promo.claim.principals} orgs / ${promo.claim.vendors} vendors, log #${promo.claim.log_index ?? 0})`,
    };

    return {
      scenarioId,
      scenarioMode: "fixture",
      mode,
      healed: after.passed,
      status: after.status,
      totalLatencyMs: Number((beforeMs + afterMs).toFixed(2)),
      turns: 1,
      exposed: pub.exposed,
      vaultSealedCount: pub.vaultAcceptedCount,
      message: after.passed
        ? `Healed ${primary.file} in 1 turn using verified ${promo.claim.kind} claim (${promo.claim.principals} orgs / ${promo.claim.vendors} vendors).`
        : `Verifier failed after applying claim (exit ${after.exitCode}).`,
      steps: [step1, step2],
      patchedHttp: null,
      primaryFile: primary.file,
      starterCode: primary.content,
      patchedCode,
      diffLines,
      promotedClaimUsed: promo.claim,
      proof: promo.proof,
      treeHead: promo.treeHead,
      renderedContext: promo.renderedContext,
    };
  });
}

async function refreshScenarioLogProofs(session: DemoSession): Promise<TreeHead> {
  const log = session.scenarioLog;
  if (!log.keys) {
    log.keys = await generateKeyPair();
  }
  const hashes = log.leaves.map((l) => l.hash);
  const root = await rootFromLeaves(hashes);
  const treeHead = await signTreeHead(
    { tree_size: hashes.length, root, at: Date.now() },
    log.keys.privateKey,
    log.keys.publicKey,
  );
  log.treeHead = treeHead;

  for (let i = 0; i < log.leaves.length; i++) {
    const leaf = log.leaves[i]!;
    const path = await auditPathFromLeaves(i, hashes);
    const proof: InclusionProof = {
      claim_id: leaf.event.claim_id,
      event: leaf.event,
      leaf_index: i,
      leaf_hash: leaf.hash,
      tree_size: hashes.length,
      audit_path: path,
      root: treeHead.root,
    };
    const existing = session.scenarioClaims.get(leaf.scenarioId);
    if (existing) {
      session.scenarioClaims.set(leaf.scenarioId, {
        ...existing,
        proof,
        treeHead,
      });
    }
  }

  return treeHead;
}

export async function convergePlaygroundScenario(
  session: DemoSession,
  scenarioId: unknown,
): Promise<ConvergeScenarioResponse> {
  if (!isValidScenarioId(scenarioId)) {
    throw new PlaygroundValidationError("invalid_scenario_id", `Unknown scenarioId: ${String(scenarioId)}`);
  }

  if (scenarioId === ACME_SCENARIO_ID) {
    let pub = session.engine.publicState();
    if (pub.docsVariant === "fixed") {
      await session.engine.reset();
      pub = session.engine.publicState();
    }
    if (pub.digest.claims.length === 0) {
      await session.engine.stageHonestOrg(1);
      await session.engine.stageHonestOrg(2);
      await session.engine.stageHonestOrg(3);
    }
    const state = session.engine.publicState();
    const graph = session.graph.snapshot();
    const claim = state.digest.claims[0]!;
    const proof = session.engine.getProof(claim.claim_id)!;
    return {
      scenarioId,
      promoted: true,
      claim,
      proof,
      treeHead: state.treeHead,
      state,
      graph,
    };
  }

  const existing = session.scenarioClaims.get(scenarioId);
  if (existing) {
    return {
      scenarioId,
      promoted: true,
      claim: existing.claim,
      proof: existing.proof,
      treeHead: existing.treeHead,
      state: session.engine.publicState(),
      graph: session.graph.snapshot(),
    };
  }

  const curated = await getCuratedClaimForScenario(scenarioId);
  const requiredOrgs = K[curated.entry.risk_tier];
  const chosenOrgs = SIMULATED_CONVERGENCE_ORGS.slice(0, requiredOrgs);
  const principals = [...new Set(chosenOrgs.map((o) => o.org))].sort();
  const vendors = [...new Set(chosenOrgs.map((o) => o.vendor))].sort();
  const now = Date.now();
  const claimId = newClaimId();
  const clusterId = `cls_${ulid()}`;
  const leafIndex = session.scenarioLog.leaves.length;

  const promoRecord = {
    type: "promotion",
    event_id: `evt_${ulid()}`,
    room: curated.task.room,
    claim_id: claimId,
    cluster_id: clusterId,
    at: now,
    digest_version: 1,
    error_sig: curated.entry.error_sig,
    section_hash: curated.entry.section_hash,
    version_range: curated.entry.version_range,
    risk_tier: curated.entry.risk_tier,
    kind: curated.entry.kind,
    fix: curated.entry.fix,
    principals,
    vendors,
    trust_clusters: principals.map((_, idx) => `tc_${idx + 1}`),
    contributions: [],
  } as PromotionRecord;

  const claim = {
    claim_id: claimId,
    cluster_id: clusterId,
    error_sig: curated.entry.error_sig,
    section_hash: curated.entry.section_hash,
    version_range: curated.entry.version_range,
    kind: curated.entry.kind,
    fix: curated.entry.fix,
    risk_tier: curated.entry.risk_tier,
    state: "active",
    principals: principals.length,
    vendors: vendors.length,
    evidence: curated.entry.evidence,
    ...(curated.entry.source_ref ? { source_ref: curated.entry.source_ref } : {}),
    promoted_at: now,
    log_index: leafIndex,
  } as DigestEntry;

  const hash = await leafHash(canonicalJson(promoRecord));
  session.scenarioLog.leaves.push({
    scenarioId,
    event: promoRecord,
    hash,
    appendedAt: now,
  });

  const placeholder: ScenarioPromotion = {
    scenarioId,
    claim,
    proof: {
      claim_id: claimId,
      event: promoRecord,
      leaf_index: leafIndex,
      leaf_hash: hash,
      tree_size: session.scenarioLog.leaves.length,
      audit_path: [],
      root: hash,
    },
    treeHead: {
      tree_size: session.scenarioLog.leaves.length,
      root: hash,
      at: now,
      log_key: "",
      sig: "",
    },
    renderedContext: renderClaims([claim]),
    promotedAt: now,
  };
  session.scenarioClaims.set(scenarioId, placeholder);

  await refreshScenarioLogProofs(session);
  const finalized = session.scenarioClaims.get(scenarioId)!;

  return {
    scenarioId,
    promoted: true,
    claim: finalized.claim,
    proof: finalized.proof,
    treeHead: finalized.treeHead,
    state: session.engine.publicState(),
    graph: session.graph.snapshot(),
  };
}

export function getSessionProof(session: DemoSession, claimId: string): InclusionProof | null {
  const fromEngine = session.engine.getProof(claimId);
  if (fromEngine) return fromEngine;
  for (const promo of session.scenarioClaims.values()) {
    if (promo.claim.claim_id === claimId) {
      return promo.proof;
    }
  }
  return null;
}
