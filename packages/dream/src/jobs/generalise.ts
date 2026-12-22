/**
 * Job 2: generalise across rooms. When the same fix is promoted in several rooms under one path prefix,
 * propose a site-level claim with derived_from edges to each source. The proposal is origin `dreamed`
 * and UNSERVED until sandboxProbe passes. This module never promotes anything.
 */

import {
  riskTierOf,
  canonicalFix,
  canonicalFixJson,
  parseRoomId,
  rangesOverlap,
  sha256,
  toHex,
  webRoomId,
  type Fix,
  type FixKind,
  type KindedFix,
  type PromotableTier,
} from "@cm/shared";
import { edgeId, nodeIds, type GraphStore } from "../graph/types";

export type PromotedClaimView = KindedFix & {
  claim_id: string;
  room: string;
  error_sig: string;
  version_range: string;
  /** Only active claims are considered; undefined means active. */
  state?: string;
};

export interface GeneraliseOptions {
  /** Minimum distinct source rooms under a prefix. Default 3. */
  minRooms?: number;
  /** Allow a whole-origin ("/") prefix. Default false. */
  allowRoot?: boolean;
}

export interface GeneralisationProposal {
  /** Content-derived key; stable across runs. */
  key: string;
  /** Deterministic "clm_" + 26 Crockford chars, derived from key. */
  claim_id: string;
  cluster_id: string;
  origin: "dreamed";
  /** Always false here. Only sandboxProbe + the room's markSandboxPassed can change what is served. */
  served: false;
  /** Site-level room id (web room for origin + prefix). */
  room: string;
  site: string;
  prefix: string;
  error_sig: string;
  kind: FixKind;
  fix: Fix;
  version_range: string;
  risk_tier: PromotableTier;
  derived_from: string[];
  source_rooms: string[];
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 26-char ULID-shaped id from 16 bytes (first char limited to 0-7, as ULID requires). */
export function ulidShapedFrom(bytes: Uint8Array): string {
  let bits = "00"; // 130 bits total: two leading zero bits
  for (let i = 0; i < 16; i++) bits += bytes[i]!.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < 26; i++) out += CROCKFORD[parseInt(bits.slice(i * 5, i * 5 + 5), 2)];
  return out;
}

function segments(path: string): string[] {
  return path.split("/").filter(Boolean);
}

export async function generalise(
  promoted: readonly PromotedClaimView[],
  opts: GeneraliseOptions = {},
): Promise<GeneralisationProposal[]> {
  const minRooms = opts.minRooms ?? 3;
  const groups = new Map<string, { origin: string; path: string[]; room: string; claim: PromotedClaimView }[]>();
  for (const c of promoted) {
    if (c.state !== undefined && c.state !== "active") continue;
    const rk = parseRoomId(c.room);
    if (!rk.ok || rk.value.surface !== "web") continue;
    const path = segments(rk.value.path);
    const gk = [rk.value.origin, c.error_sig, c.kind, canonicalFixJson(c.kind, c.fix as never)].join("\u0000");
    (groups.get(gk) ?? groups.set(gk, []).get(gk)!).push({
      origin: rk.value.origin,
      path,
      room: c.room,
      claim: c,
    });
  }

  const proposals: GeneralisationProposal[] = [];
  for (const [, entries] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    // One entry per page room (a room can appear with several claims under rare cluster splits).
    const byRoom = new Map(entries.map((e) => [e.room, e]));
    let remaining = [...byRoom.values()];
    const maxDepth = Math.max(0, ...remaining.map((e) => e.path.length));
    for (let depth = maxDepth; depth >= (opts.allowRoot ? 0 : 1) && remaining.length >= minRooms; depth--) {
      const buckets = new Map<string, typeof remaining>();
      for (const e of remaining) {
        if (e.path.length < depth) continue;
        const p = e.path.slice(0, depth).join("/");
        (buckets.get(p) ?? buckets.set(p, []).get(p)!).push(e);
      }
      for (const [p, bucket] of [...buckets].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (bucket.length < minRooms) continue;
        const proposal = await buildProposal(p === "" ? "/" : "/" + p, bucket);
        if (!proposal) continue;
        proposals.push(proposal);
        const used = new Set(proposal.source_rooms);
        remaining = remaining.filter((e) => !used.has(e.room));
      }
    }
  }
  return proposals.sort((a, b) => a.key.localeCompare(b.key));
}

async function buildProposal(
  prefix: string,
  bucket: { origin: string; room: string; claim: PromotedClaimView }[],
): Promise<GeneralisationProposal | null> {
  // Pick the most common version range; keep only sources that overlap it.
  const counts = new Map<string, number>();
  for (const b of bucket) counts.set(b.claim.version_range, (counts.get(b.claim.version_range) ?? 0) + 1);
  const range = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
  const sources = bucket.filter((b) => rangesOverlap(b.claim.version_range, range));
  if (sources.length < 1) return null;
  const sample = sources[0]!.claim;
  const origin = sources[0]!.origin;
  const room = webRoomId(origin, prefix);
  if (!room.ok) return null;

  const derived = sources.map((s) => s.claim.claim_id).sort();
  const keyMaterial = ["gen", room.value, sample.error_sig, sample.kind, canonicalFixJson(sample.kind, sample.fix as never), range].join("|");
  const digest = await sha256(keyMaterial);
  const key = "gen_" + toHex(digest).slice(0, 32);
  return {
    key,
    claim_id: "clm_" + ulidShapedFrom(digest),
    cluster_id: key,
    origin: "dreamed",
    served: false,
    room: room.value,
    site: origin,
    prefix,
    error_sig: sample.error_sig,
    kind: sample.kind,
    fix: canonicalFix(sample.kind, sample.fix as never) as Fix,
    version_range: range,
    risk_tier: riskTierOf(sample.kind),
    derived_from: derived,
    source_rooms: sources.map((s) => s.room).sort(),
  };
}

/**
 * Write a proposal into the graph: a `dreamed` Claim node (never sandbox-verified here) with
 * derived_from edges to every source. Idempotent per proposal key. Returns false on replay.
 */
export async function applyProposal(store: GraphStore, p: GeneralisationProposal, at: number): Promise<boolean> {
  const key = `gen:${p.key}`;
  if (await store.hasApplied(key)) return false;
  const id = nodeIds.claim(p.claim_id);
  await store.upsertNode({
    id,
    type: "Claim",
    origin: "dreamed",
    t_valid: at,
    props: {
      claim_id: p.claim_id,
      room: p.room,
      cluster_id: p.cluster_id,
      error_sig: p.error_sig,
      version_range: p.version_range,
      kind: p.kind,
      fix: p.fix,
      risk_tier: p.risk_tier,
      state: "proposed",
      state_at: at,
      proposal_key: p.key,
      prefix: p.prefix,
      derived_from: p.derived_from,
    },
  });
  const sig = nodeIds.sig(p.error_sig);
  const page = nodeIds.page(p.room);
  await store.upsertNode({ id: sig, type: "ErrorSignature", origin: "observed", t_valid: at, props: { error_sig: p.error_sig } });
  await store.upsertNode({ id: page, type: "Page", origin: "dreamed", t_valid: at, props: { room: p.room } });
  await store.addEdge({ id: edgeId("fixes", id, sig, at), type: "fixes", src: id, dst: sig, t_valid: at });
  await store.addEdge({ id: edgeId("applies_to", id, page, at), type: "applies_to", src: id, dst: page, t_valid: at });
  for (const src of p.derived_from) {
    const dst = nodeIds.claim(src);
    await store.addEdge({ id: edgeId("derived_from", id, dst, at), type: "derived_from", src: id, dst, t_valid: at });
  }
  await store.markApplied(key, at);
  return true;
}

/** Rebuild proposals still waiting for a sandbox probe (dreamed, valid, not verified). */
export async function pendingProposals(store: GraphStore): Promise<GeneralisationProposal[]> {
  const nodes = await store.nodesByType("Claim", { origin: "dreamed" });
  const out: GeneralisationProposal[] = [];
  for (const n of nodes) {
    if (n.sandbox_verified || n.props.state !== "proposed") continue;
    const p = n.props;
    const room = String(p.room);
    const rk = parseRoomId(room);
    out.push({
      key: String(p.proposal_key),
      claim_id: String(p.claim_id),
      cluster_id: String(p.cluster_id),
      origin: "dreamed",
      served: false,
      room,
      site: rk.ok && rk.value.surface === "web" ? rk.value.origin : "",
      prefix: String(p.prefix ?? "/"),
      error_sig: String(p.error_sig),
      kind: p.kind as FixKind,
      fix: p.fix as Fix,
      version_range: String(p.version_range),
      risk_tier: p.risk_tier as PromotableTier,
      derived_from: (p.derived_from as string[]) ?? [],
      source_rooms: [],
    });
  }
  return out;
}
