/**
 * Maps promotion / demotion / retirement events (and receipts) into graph changes.
 * Idempotent: replays of an event id are no-ops, and out-of-order replays never resurrect a claim.
 */

import {
  canonicalFixJson,
  canonicalSymbol,
  pageRoomId,
  rangesOverlap,
  type FixKind,
  type KindedFix,
  type PromotionEvent,
  type PromotionRecord,
} from "@cm/shared";
import { edgeId, nodeIds, type GraphStore } from "./types";

export interface IngestOptions {
  /** Transparency-log index of the event, when the transport knows it. */
  log_index?: number;
}

export type IngestResult =
  | { applied: true }
  | { applied: false; reason: "duplicate" | "stale" };

/** The symbol-like subject of a fix, used for Symbol nodes. */
export function symbolOfFix(p: KindedFix): string {
  switch (p.kind) {
    case "rename_param":
    case "remove_param":
    case "add_header":
    case "change_default":
    case "make_async":
    case "move_response_field":
      return canonicalSymbol(p.fix.symbol);
    case "rename_symbol":
      return canonicalSymbol(p.fix.from);
    case "replace_chain":
      return canonicalSymbol(p.fix.from_symbol);
    case "rename_import":
      return p.fix.module;
    case "move_import":
      return p.fix.from_module;
    case "min_version":
      return p.fix.name;
    case "config_key":
      return p.fix.file;
  }
}

export async function ingestEvent(store: GraphStore, event: PromotionEvent, opts: IngestOptions = {}): Promise<IngestResult> {
  const key = `evt:${event.event_id}`;
  if (await store.hasApplied(key)) return { applied: false, reason: "duplicate" };

  let result: IngestResult;
  switch (event.type) {
    case "promotion":
      result = await ingestPromotion(store, event, opts);
      break;
    case "demotion":
      result = await ingestDemotion(store, event);
      break;
    case "retirement":
      result = await ingestRetirement(store, event);
      break;
  }
  const first = await store.markApplied(key, event.at);
  if (!first) return { applied: false, reason: "duplicate" };
  return result;
}

async function ingestPromotion(store: GraphStore, e: PromotionRecord, opts: IngestOptions): Promise<IngestResult> {
  const at = e.at;
  const claimNode = nodeIds.claim(e.claim_id);
  const existing = await store.getNode(claimNode);
  if (existing?.t_invalid != null) return { applied: false, reason: "stale" };

  const fixKey = canonicalFixJson(e.kind as FixKind, e.fix as never);
  await store.upsertNode({
    id: claimNode,
    type: "Claim",
    origin: "converged",
    t_valid: at,
    props: {
      claim_id: e.claim_id,
      room: e.room,
      cluster_id: e.cluster_id,
      error_sig: e.error_sig,
      section_hash: e.section_hash,
      version_range: e.version_range,
      kind: e.kind,
      fix: e.fix,
      fix_key: fixKey,
      risk_tier: e.risk_tier,
      state: "active",
      state_at: at,
      principals: e.principals.length,
      vendors: e.vendors.length,
      trust_clusters: e.trust_clusters.length,
      digest_version: e.digest_version,
      promoted_at: at,
      ...(opts.log_index !== undefined ? { log_index: opts.log_index } : {}),
      // N1: the logged commitment a later CandidateBatch must match (ingestCandidates).
      ...(typeof e.candidates_commitment === "string" ? { candidates_commitment: e.candidates_commitment } : {}),
    },
  });

  const page = nodeIds.page(pageRoomId(e.room));
  const sig = nodeIds.sig(e.error_sig);
  const sym = nodeIds.symbol(symbolOfFix(e as KindedFix));
  const pv = nodeIds.packageVersion(e.room, e.version_range);
  await store.upsertNode({ id: page, type: "Page", origin: "observed", t_valid: at, props: { room: pageRoomId(e.room) } });
  await store.upsertNode({ id: sig, type: "ErrorSignature", origin: "observed", t_valid: at, props: { error_sig: e.error_sig } });
  await store.upsertNode({ id: sym, type: "Symbol", origin: "observed", t_valid: at, props: { symbol: symbolOfFix(e as KindedFix) } });
  await store.upsertNode({ id: pv, type: "PackageVersion", origin: "observed", t_valid: at, props: { room: e.room, version_range: e.version_range } });

  await store.addEdge({ id: edgeId("fixes", claimNode, sig, at), type: "fixes", src: claimNode, dst: sig, t_valid: at });
  await store.addEdge({ id: edgeId("applies_to", claimNode, page, at), type: "applies_to", src: claimNode, dst: page, t_valid: at });
  await store.addEdge({ id: edgeId("applies_to", claimNode, sym, at), type: "applies_to", src: claimNode, dst: sym, t_valid: at });
  await store.addEdge({ id: edgeId("observed_on", claimNode, pv, at), type: "observed_on", src: claimNode, dst: pv, t_valid: at });

  for (const org of e.principals) {
    const orgNode = nodeIds.principal(org);
    await store.upsertNode({ id: orgNode, type: "Principal", origin: "observed", t_valid: at, props: { org } });
    const c = e.contributions.find((x) => x.org === org);
    await store.addEdge({
      id: edgeId("converged_by", claimNode, orgNode, at),
      type: "converged_by",
      src: claimNode,
      dst: orgNode,
      t_valid: at,
      props: c ? { vendor: c.vendor, harness: c.harness } : {},
    });
  }

  // Two valid but different fixes for the same error in the same room: record the contradiction.
  const sameSig = await store.edgesTo(sig, { type: "fixes" });
  for (const edge of sameSig) {
    if (edge.src === claimNode) continue;
    const other = await store.getNode(edge.src);
    if (!other || other.t_invalid !== null || other.props.room !== e.room) continue;
    const otherState = other.props.state;
    if (otherState === "retired") continue;
    if (other.props.fix_key === fixKey && other.props.kind === e.kind) continue;
    if (typeof other.props.version_range === "string" && !rangesOverlap(other.props.version_range, e.version_range)) continue;
    await store.addEdge({
      id: edgeId("contradicts", claimNode, other.id, at),
      type: "contradicts",
      src: claimNode,
      dst: other.id,
      t_valid: at,
    });
  }
  return { applied: true };
}

async function ensureClaimNode(store: GraphStore, e: PromotionEvent) {
  const id = nodeIds.claim(e.claim_id);
  const node = await store.getNode(id);
  if (node) return node;
  // The promotion was never seen (lost or out of order): keep a minimal node so state changes are recorded.
  return store.upsertNode({
    id,
    type: "Claim",
    origin: "converged",
    t_valid: e.at,
    props: { claim_id: e.claim_id, room: e.room, cluster_id: e.cluster_id, state: "active", state_at: 0 },
  });
}

async function ingestDemotion(store: GraphStore, e: Extract<PromotionEvent, { type: "demotion" }>): Promise<IngestResult> {
  const node = await ensureClaimNode(store, e);
  if (node.t_invalid !== null) return { applied: false, reason: "stale" };
  const stateAt = typeof node.props.state_at === "number" ? node.props.state_at : 0;
  if (e.at < stateAt) return { applied: false, reason: "stale" };
  await store.patchNodeProps(node.id, { state: e.to, state_at: e.at, demotion_reason: e.reason, digest_version: e.digest_version });
  return { applied: true };
}

async function ingestRetirement(store: GraphStore, e: Extract<PromotionEvent, { type: "retirement" }>): Promise<IngestResult> {
  const node = await ensureClaimNode(store, e);
  if (node.t_invalid !== null) return { applied: false, reason: "stale" };
  await store.patchNodeProps(node.id, { state: "retired", state_at: e.at, retirement_reason: e.reason, digest_version: e.digest_version });
  await store.invalidateNode(node.id, e.at);
  return { applied: true };
}

/** Record that `newClaim` supersedes `oldClaim` (claim ids). The old node is marked, not invalidated. */
export async function linkSupersedes(store: GraphStore, newClaim: string, oldClaim: string, at: number): Promise<void> {
  const a = nodeIds.claim(newClaim);
  const b = nodeIds.claim(oldClaim);
  await store.addEdge({ id: edgeId("supersedes", a, b, at), type: "supersedes", src: a, dst: b, t_valid: at });
  await store.patchNodeProps(b, { superseded_by: newClaim });
}

// ---------------------------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------------------------

export interface ReceiptRecord {
  claim_id: string;
  org: string;
  resolved: boolean;
  version: string;
  env_hash: string;
  at: number;
}

/**
 * Receipts become `receipt_by` edges (Claim -> Principal); the nightly reputation job reads them. Per (org, claim_id)
 * only the LATEST receipt counts (N7, as the room aggregates them): a newer `at` invalidates the current edge and adds
 * one with t_valid = at; an older or equal `at` (a replay, or a late delivery) is ignored. So an org that first
 * reported `resolved: true` and later `false` is a negative rater, and re-sending never inflates an edge. Callers
 * pass only verified records (receipts.ts verifyReceiptBatch). Returns how many records changed the graph.
 */
export async function ingestReceipts(store: GraphStore, receipts: readonly ReceiptRecord[]): Promise<number> {
  let n = 0;
  for (const r of receipts) {
    const claim = nodeIds.claim(r.claim_id);
    const org = nodeIds.principal(r.org);
    const prior = (await store.edgesFrom(claim, { type: "receipt_by", includeInvalid: true })).filter((e) => e.dst === org);
    if (prior.some((e) => e.t_valid >= r.at)) continue;
    await store.upsertNode({ id: org, type: "Principal", origin: "observed", t_valid: r.at, props: { org: r.org } });
    for (const e of prior) if (e.t_invalid === null) await store.invalidateEdge(e.id, r.at);
    await store.addEdge({
      id: edgeId("receipt_by", claim, org, r.at),
      type: "receipt_by",
      src: claim,
      dst: org,
      t_valid: r.at,
      props: { resolved: r.resolved, version: r.version, env_hash: r.env_hash, at: r.at },
    });
    n++;
  }
  return n;
}

// ---------------------------------------------------------------------------------------------
// Promotion candidates (N1)
// ---------------------------------------------------------------------------------------------

export type CandidateIngest =
  | { applied: true; edges: number }
  | { applied: false; reason: "duplicate" | "claim_unknown" | "no_commitment" | "commitment_mismatch" };

/**
 * A verified CandidateBatch becomes `co_converged` edges (Claim -> Principal), t_valid = the claim's promotion time.
 * The batch must match the candidates_commitment logged with the promotion (recomputed by the caller as `commitment`),
 * so neither the transport nor a token holder can add candidates to a claim. Orgs that are converged_by principals of
 * the claim are skipped. Idempotent per claim.
 */
export async function ingestCandidates(
  store: GraphStore,
  claimId: string,
  commitment: string,
  orgs: readonly string[],
): Promise<CandidateIngest> {
  const key = `cand:${claimId}`;
  if (await store.hasApplied(key)) return { applied: false, reason: "duplicate" };
  const claim = nodeIds.claim(claimId);
  const node = await store.getNode(claim);
  if (!node || typeof node.props.promoted_at !== "number") return { applied: false, reason: "claim_unknown" };
  if (typeof node.props.candidates_commitment !== "string") return { applied: false, reason: "no_commitment" };
  if (node.props.candidates_commitment !== commitment) return { applied: false, reason: "commitment_mismatch" };
  const at = node.props.promoted_at;
  const counted = new Set((await store.edgesFrom(claim, { type: "converged_by", includeInvalid: true })).map((e) => e.dst));
  let edges = 0;
  for (const o of new Set(orgs)) {
    const orgNode = nodeIds.principal(o);
    if (counted.has(orgNode)) continue;
    await store.upsertNode({ id: orgNode, type: "Principal", origin: "observed", t_valid: at, props: { org: o } });
    await store.addEdge({ id: edgeId("co_converged", claim, orgNode, at), type: "co_converged", src: claim, dst: orgNode, t_valid: at });
    edges++;
  }
  await store.markApplied(key, at);
  return { applied: true, edges };
}
