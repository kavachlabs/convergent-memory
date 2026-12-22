/**
 * Validation of PromotionEvents received over HTTP (the gateway's events adapter is untrusted input), and the
 * transparency-log check every event must pass before it reaches the graph (review C1): the event's canonical leaf
 * hash must equal the leaf the Log DO holds at the claimed log_index.
 */

import {
  HEX64_RE,
  ORG_ID_RE,
  canonicalJson,
  isValidErrorSigs,
  leafHash,
  parseFix,
  type LogEntry,
  type DemotionRecord,
  type PromotionEvent,
  type PromotionRecord,
  type ReputationRunRecord,
  type RetirementRecord,
  type TreeHead,
} from "@cm/shared";

const EVT_RE = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const STATES = ["active", "contested", "stale_reverify", "retired"];
const DEMOTE_TO = ["contested", "stale_reverify"];
const DEMOTE_REASON = ["failed_receipts", "section_changed"];
const RETIRE_REASON = ["docs_fix_merged", "section_changed", "superseded"];

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 600;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 1000 && v.every(isStr);

export function parsePromotionEvent(v: unknown): PromotionEvent | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.event_id !== "string" || !EVT_RE.test(o.event_id)) return null;
  if (!isStr(o.room) || !isStr(o.claim_id) || !isStr(o.cluster_id) || !isNum(o.at) || !isNum(o.digest_version)) return null;
  const base = { event_id: o.event_id, room: o.room, claim_id: o.claim_id, cluster_id: o.cluster_id, at: o.at, digest_version: o.digest_version };
  switch (o.type) {
    case "promotion": {
      if (typeof o.error_sig !== "string" || !HEX64_RE.test(o.error_sig)) return null;
      if (o.error_sigs !== undefined && !isValidErrorSigs(o.error_sigs, o.error_sig)) return null;
      if (typeof o.section_hash !== "string" || !HEX64_RE.test(o.section_hash)) return null;
      if (!isStr(o.version_range) || o.version_range.length > 64) return null;
      if (o.risk_tier !== 1 && o.risk_tier !== 2) return null;
      if (!strArr(o.principals) || !strArr(o.vendors) || !strArr(o.trust_clusters)) return null;
      if (!Array.isArray(o.contributions)) return null;
      for (const c of o.contributions) {
        if (typeof c !== "object" || c === null) return null;
        const r = c as Record<string, unknown>;
        if (!isStr(r.org) || !isStr(r.vendor) || !isStr(r.harness)) return null;
      }
      if (o.candidates_commitment !== undefined && (typeof o.candidates_commitment !== "string" || !HEX64_RE.test(o.candidates_commitment)))
        return null;
      const fix = parseFix(o.kind, o.fix);
      if (!fix.ok) return null;
      return {
        ...base,
        type: "promotion",
        error_sig: o.error_sig,
        ...(o.error_sigs !== undefined ? { error_sigs: o.error_sigs } : {}),
        section_hash: o.section_hash,
        version_range: o.version_range,
        risk_tier: o.risk_tier,
        principals: o.principals,
        vendors: o.vendors,
        trust_clusters: o.trust_clusters,
        contributions: o.contributions as PromotionRecord["contributions"],
        ...(typeof o.candidates_commitment === "string" ? { candidates_commitment: o.candidates_commitment } : {}),
        ...fix.value,
      } as PromotionRecord;
    }
    case "demotion":
      if (!STATES.includes(o.from as string) || !DEMOTE_TO.includes(o.to as string) || !DEMOTE_REASON.includes(o.reason as string)) return null;
      return { ...base, type: "demotion", from: o.from, to: o.to, reason: o.reason } as DemotionRecord;
    case "retirement":
      if (!STATES.includes(o.from as string) || o.to !== "retired" || !RETIRE_REASON.includes(o.reason as string)) return null;
      return { ...base, type: "retirement", from: o.from, to: "retired", reason: o.reason } as RetirementRecord;
    default:
      return null;
  }
}

/**
 * Accepts a bare event or `{ event, log_index? }`. `raw` is the event object exactly as received: its canonical JSON
 * is what the Log DO hashed, so log verification hashes `raw`, not the re-built `event`.
 */
export function parseEventEnvelope(v: unknown): { event: PromotionEvent; raw: unknown; log_index?: number } | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const raw = "event" in o && typeof o.event === "object" ? o.event : v;
  const event = parsePromotionEvent(raw);
  if (!event) return null;
  const li = "event" in o ? o.log_index : undefined;
  return typeof li === "number" && Number.isSafeInteger(li) && li >= 0 ? { event, raw, log_index: li } : { event, raw };
}

export function parseReputationRunRecord(v: unknown): ReputationRunRecord | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.type !== "reputation_run") return null;
  if (typeof o.event_id !== "string" || !EVT_RE.test(o.event_id)) return null;
  if (typeof o.edges_hash !== "string" || !HEX64_RE.test(o.edges_hash)) return null;
  if (typeof o.edge_count !== "number" || !Number.isSafeInteger(o.edge_count) || o.edge_count < 0) return null;
  if (typeof o.principal_count !== "number" || !Number.isSafeInteger(o.principal_count) || o.principal_count < 0) return null;
  if (!Array.isArray(o.founders) || !o.founders.every((f) => typeof f === "string" && ORG_ID_RE.test(f))) return null;
  if (!isNum(o.at)) return null;
  return {
    type: "reputation_run",
    event_id: o.event_id,
    edges_hash: o.edges_hash,
    edge_count: o.edge_count,
    principal_count: o.principal_count,
    founders: o.founders as string[],
    at: o.at,
  };
}

/** True for valid non-claim log leaves (e.g. `reputation_run`) that /events ignores cleanly. */
export function isIgnoredLogEvent(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  const raw = "event" in o && typeof o.event === "object" && o.event !== null ? o.event : v;
  return parseReputationRunRecord(raw) !== null;
}

/** Read access to the transparency log (GET /v1/log/{index}). entry() returns null for a missing index, throws on transport errors. */
export interface LogReader {
  entry(index: number): Promise<LogEntry | null>;
  head?(): Promise<TreeHead | null>;
}

/**
 * LogReader over the gateway's public GET {base}/v1/log/{index}. Works on both targets: on Cloudflare pass the
 * ROOMS_HTTP service binding's fetch (base is then any origin), self-hosted the cluster LB's URL (ROOMS_URL).
 */
export function httpLogReader(base: string, f: typeof fetch): LogReader {
  const root = base.replace(/\/+$/, "");
  return {
    async entry(index) {
      const res = await f(`${root}/v1/log/${index}`, { headers: { accept: "application/json" } });
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`log read returned ${res.status}`);
      }
      return (await res.json()) as LogEntry;
    },
    async head() {
      const res = await f(`${root}/v1/log/head`, { headers: { accept: "application/json" } });
      if (res.status === 404 || res.status === 503) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`log head returned ${res.status}`);
      }
      return (await res.json()) as TreeHead;
    },
  };
}

export type LogCheck = { ok: true } | { ok: false; reason: "no_log_index" | "not_in_log" | "leaf_mismatch" | "log_unavailable" };

/**
 * An event is accepted only if the Log DO holds exactly it: entry(log_index) exists, its leaf hash equals
 * leafHash(canonicalJson(raw event)), and the served entry is self-consistent (its own event hashes to that leaf).
 */
export async function verifyEventInLog(raw: unknown, logIndex: number | undefined, log: LogReader): Promise<LogCheck> {
  if (logIndex === undefined) return { ok: false, reason: "no_log_index" };
  let entry: LogEntry | null;
  try {
    entry = await log.entry(logIndex);
  } catch {
    return { ok: false, reason: "log_unavailable" };
  }
  if (!entry || entry.index !== logIndex || typeof entry.leaf_hash !== "string") return { ok: false, reason: "not_in_log" };
  let mine: string;
  let theirs: string;
  try {
    mine = await leafHash(canonicalJson(raw));
    theirs = await leafHash(canonicalJson(entry.event));
  } catch {
    return { ok: false, reason: "leaf_mismatch" };
  }
  if (mine !== entry.leaf_hash || theirs !== entry.leaf_hash) return { ok: false, reason: "leaf_mismatch" };
  return { ok: true };
}
