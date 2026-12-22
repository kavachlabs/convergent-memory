/**
 * Sandbox verdicts (spec sections 6 and 8): the single parser for an external probe runner's answer, shared by the
 * server's SandboxAdapter (tier-2 re-check) and the dream worker (dreamed-claim probes). The runner lives outside
 * workerd and is untrusted: its verdict must echo the probe id, and a pass needs passed=true AND observed statuses
 * showing the failure reproduced (before_status >= 400) and the fix worked (after_status < SUCCESS_STATUS_LT).
 */

import type { Fix, FixKind } from "./claim";
import { SUCCESS_STATUS_LT } from "./constants";

export interface SandboxProbeRequestBase {
  /** Deterministic probe key; the runner may cache by it. */
  probe_id: string;
  room: string;
  error_sig: string;
  kind: FixKind;
  fix: Fix;
  version_range: string;
}

/** Tier-2 room re-check probe request sent by the server's SandboxAdapter. */
export interface RoomSandboxProbeRequest extends SandboxProbeRequestBase {
  cluster_id: string;
  risk_tier: 2;
}

/** Generalised-claim probe request sent by the dream worker. */
export interface DreamSandboxProbeRequest extends SandboxProbeRequestBase {
  claim_id: string;
  derived_from: string[];
}

export type SandboxProbeRequest = RoomSandboxProbeRequest | DreamSandboxProbeRequest;

export interface SandboxVerdict {
  passed: boolean;
  before_status: number;
  after_status: number;
  /** Runner identifier (closed token). */
  runner: string;
  /** Optional wall time reported by the runner (ms). */
  duration_ms?: number;
}

export const SANDBOX_RUNNER_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const status = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 100 && x <= 599;

/** Validate untrusted runner output. Null if malformed or about another probe (probe_id must equal `probeId`). */
export function parseSandboxVerdict(v: unknown, probeId: string): SandboxVerdict | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.probe_id !== "string" || o.probe_id !== probeId || typeof o.passed !== "boolean") return null;
  if (!status(o.before_status) || !status(o.after_status)) return null;
  if (typeof o.runner !== "string" || !SANDBOX_RUNNER_RE.test(o.runner)) return null;
  const out: SandboxVerdict = { passed: o.passed, before_status: o.before_status, after_status: o.after_status, runner: o.runner };
  if (o.duration_ms !== undefined) {
    if (typeof o.duration_ms !== "number" || !Number.isFinite(o.duration_ms) || o.duration_ms < 0) return null;
    out.duration_ms = o.duration_ms;
  }
  return out;
}

/** True only for a well-formed verdict that passed and shows failure-before / success-after. */
export function verdictPasses(v: SandboxVerdict | null | undefined): boolean {
  return !!v && v.passed === true && v.before_status >= 400 && v.after_status < SUCCESS_STATUS_LT;
}
