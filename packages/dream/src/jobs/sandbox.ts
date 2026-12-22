/**
 * Job 3: verify in a sandbox, never on visitors. The runner lives OUTSIDE workerd (container or VM);
 * this side only speaks typed JSON to it over HTTP. A pass is the only thing that lets a dreamed
 * claim be served.
 *
 * Dreamed (site-level, generalised) claims are served ONLY from the graph store after a passing probe.
 * In v1 they are never inserted into a room's promoted table and this job never calls a room: rooms
 * promote only their own converged clusters, and a room's tier-2 clusters are sandbox-checked by the
 * room's own alarm (server SandboxAdapter), so the dream worker never needs to read staging.
 */

import { deriveOpId, parseSandboxVerdict, verdictPasses, type SandboxVerdict } from "@cm/shared";
import type { GraphStore } from "../graph/types";
import { nodeIds } from "../graph/types";
import type { GeneralisationProposal } from "./generalise";

export interface SandboxProbeRequest {
  probe_id: string;
  room: string;
  claim_id: string;
  error_sig: string;
  kind: GeneralisationProposal["kind"];
  fix: GeneralisationProposal["fix"];
  version_range: string;
  derived_from: string[];
}

/** A runner verdict (the single shared parser: @cm/shared parseSandboxVerdict) plus the echoed probe id. */
export interface SandboxProbeResult extends SandboxVerdict {
  probe_id: string;
}

export interface SandboxRunner {
  run(req: SandboxProbeRequest): Promise<SandboxProbeResult>;
}

/** Validate untrusted runner output for `probeId` (shared parser; null if malformed or about another probe). */
export function parseProbeResult(v: unknown, probeId: string): SandboxProbeResult | null {
  const verdict = parseSandboxVerdict(v, probeId);
  return verdict ? { probe_id: probeId, ...verdict } : null;
}

export interface HttpRunnerOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Runner that POSTs the request to an external sandbox service and validates its JSON reply. */
export function createHttpSandboxRunner(opts: HttpRunnerOptions): SandboxRunner {
  const f = opts.fetch ?? fetch;
  return {
    async run(req) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 120_000);
      try {
        const res = await f(opts.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          },
          body: JSON.stringify(req),
          signal: ctl.signal,
        });
        if (!res.ok) throw new Error(`sandbox runner returned ${res.status}`);
        const parsed = parseProbeResult(await res.json(), req.probe_id);
        if (!parsed) throw new Error("sandbox runner returned a malformed result");
        return parsed;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Stub for tests and local dev. Passes (before 400, after 200) unless told otherwise. */
export function createStubSandboxRunner(
  behaviour: boolean | ((req: SandboxProbeRequest) => Partial<SandboxProbeResult>) = true,
): SandboxRunner & { calls: SandboxProbeRequest[] } {
  const calls: SandboxProbeRequest[] = [];
  return {
    calls,
    async run(req) {
      calls.push(req);
      const base: SandboxProbeResult = {
        probe_id: req.probe_id,
        passed: behaviour === true,
        before_status: 400,
        after_status: behaviour === true ? 200 : 400,
        runner: "stub",
        duration_ms: 0,
      };
      return typeof behaviour === "function" ? { ...base, ...behaviour(req) } : base;
    },
  };
}

export interface SandboxProbeDeps {
  runner: SandboxRunner;
  store?: GraphStore;
}

export type SandboxProbeOutcome =
  | { status: "passed"; opId: string; result: SandboxProbeResult }
  | { status: "failed"; reason: "runner_failed" | "bad_evidence" | "probe_mismatch"; result: SandboxProbeResult }
  | { status: "error"; error: string };

export function probeRequestOf(p: GeneralisationProposal): SandboxProbeRequest {
  return {
    probe_id: p.key,
    room: p.room,
    claim_id: p.claim_id,
    error_sig: p.error_sig,
    kind: p.kind,
    fix: p.fix,
    version_range: p.version_range,
    derived_from: p.derived_from,
  };
}

export async function sandboxProbe(p: GeneralisationProposal, deps: SandboxProbeDeps): Promise<SandboxProbeOutcome> {
  let result: SandboxProbeResult;
  try {
    result = await deps.runner.run(probeRequestOf(p));
  } catch (e) {
    return { status: "error", error: e instanceof Error ? e.message.slice(0, 200) : "runner error" };
  }
  if (result.probe_id !== p.key) return { status: "failed", reason: "probe_mismatch", result };
  if (!result.passed) return { status: "failed", reason: "runner_failed", result };
  // Do not trust the boolean alone: the observed statuses must show failure before and success after.
  if (!verdictPasses(result)) {
    return { status: "failed", reason: "bad_evidence", result };
  }
  const opId = await deriveOpId("sandbox_passed", p.key);
  if (deps.store) {
    const id = nodeIds.claim(p.claim_id);
    await deps.store.markSandboxVerified(id);
    await deps.store.patchNodeProps(id, { state: "active", sandbox_runner: result.runner });
  }
  return { status: "passed", opId, result };
}
