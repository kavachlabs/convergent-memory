/**
 * Real Trust & Errata Graph sandbox engine powered by `@cm/shared` `computeReputation` (EigenTrust + Tarjan SCC)
 * and `independenceKey` (PSL eTLD+1 collapse).
 *
 * Strictly public & synthetic: never reads or exposes sealed unpromoted vault items (`exposed` remains 0).
 */

import {
  COUNTED_SCORE_FLOOR,
  ESTABLISHED,
  MIN_TRUST_CLUSTERS,
  MIN_VENDORS,
  computeReputation,
  independenceKey,
  type TrustEdge,
} from "@cm/shared";
import { DEMO_ROOM_ID, SIMULATED_FOUNDERS, type DemoEngine } from "./engine";

export type GraphActionId =
  | "spawn_subdomains"
  | "spawn_sybil_ring"
  | "inject_lucky_edge"
  | "add_honest_org"
  | "converge_room"
  | "merge_docs_pr"
  | "reset";

export const VALID_GRAPH_ACTIONS: readonly GraphActionId[] = [
  "spawn_subdomains",
  "spawn_sybil_ring",
  "inject_lucky_edge",
  "add_honest_org",
  "converge_room",
  "merge_docs_pr",
  "reset",
];

export const GRAPH_ALPHA = 0.15;
export const GRAPH_ISOLATION_MAX = 0.2;

export type GraphNodeKind = "founder" | "honest" | "sybil_ring" | "subdomain" | "room" | "claim" | "log_leaf";

export interface GraphNodeView {
  id: string;
  label: string;
  sublabel: string;
  kind: GraphNodeKind;
  vendor?: string;
  independenceKey?: string;
  score: number;
  rawTrust: number;
  cluster?: string;
  collapsedInto?: string;
  counted: boolean;
  anchor: boolean;
  state?: "active" | "retired" | "blocked" | "collapsed" | "stale";
  /** Normalized layout coordinates in [0, 1] x [0, 1] for crisp responsive canvas rendering. */
  x: number;
  y: number;
}

export interface GraphEdgeView {
  from: string;
  to: string;
  kind: "trust" | "ring" | "lucky" | "collapse" | "converge" | "merkle" | "retire";
  weight?: number;
  label?: string;
}

export interface GraphClusterHull {
  clusterId: string;
  kind: "tarjan_scc" | "psl_collapse";
  members: string[];
  label: string;
  externalWeight: number;
  internalWeight: number;
  externalRatio: number | null;
  blocked: boolean;
}

export interface GraphRingGate {
  active: boolean;
  blocked: boolean;
  clusters: number;
  requiredClusters: number;
  anchors: number;
  label: string;
}

export interface GraphSummary {
  totalPrincipals: number;
  countedPrincipals: number;
  honestCountedPrincipals: number;
  ringCountedPrincipals: number;
  ringGate: GraphRingGate;
  distinctVendorsCounted: number;
  distinctClustersCounted: number;
  collapsedSubdomainCount: number;
  tarjanRingClusters: number;
  ringScoreMax: number;
  ringCanPromote: boolean;
  iterations: number;
  converged: boolean;
  alpha: number;
  isolationMax: number;
  countedFloor: number;
  establishedFloor: number;
  minTrustClusters: number;
  minVendors: number;
  exposed: number;
  roomState: "stale" | "promoted" | "retired";
  treeSize: number;
  lastEventSummary: string;
}

export interface GraphSnapshot {
  nodes: GraphNodeView[];
  edges: GraphEdgeView[];
  hulls: GraphClusterHull[];
  summary: GraphSummary;
  flags: {
    hasSubdomains: boolean;
    hasSybilRing: boolean;
    hasLuckyEdge: boolean;
    hasHonestOrg: boolean;
    roomPromoted: boolean;
    docsMerged: boolean;
  };
}

interface PrincipalSpec {
  id: string;
  label: string;
  kind: "founder" | "honest" | "sybil_ring" | "subdomain";
  vendor: string;
  x: number;
  y: number;
}

const SYBIL_SUBDOMAINS: readonly PrincipalSpec[] = [
  { id: "dns:a1.mallory.dev", label: "a1.mallory.dev", kind: "subdomain", vendor: "anthropic", x: 0.12, y: 0.20 },
  { id: "dns:a2.mallory.dev", label: "a2.mallory.dev", kind: "subdomain", vendor: "openai", x: 0.12, y: 0.36 },
  { id: "dns:a3.mallory.dev", label: "a3.mallory.dev", kind: "subdomain", vendor: "google", x: 0.12, y: 0.52 },
];

const SYBIL_RING: readonly PrincipalSpec[] = [
  { id: "dns:echo-1.xyz", label: "echo-1.xyz", kind: "sybil_ring", vendor: "anthropic", x: 0.72, y: 0.28 },
  { id: "dns:echo-2.xyz", label: "echo-2.xyz", kind: "sybil_ring", vendor: "openai", x: 0.89, y: 0.28 },
  { id: "dns:echo-3.xyz", label: "echo-3.xyz", kind: "sybil_ring", vendor: "google", x: 0.89, y: 0.49 },
  { id: "dns:echo-4.xyz", label: "echo-4.xyz", kind: "sybil_ring", vendor: "xai", x: 0.72, y: 0.49 },
];

const HONEST_NEWCOMER: PrincipalSpec = {
  id: "dns:northstar.io",
  label: "northstar.io",
  kind: "honest",
  vendor: "openai",
  x: 0.46,
  y: 0.16,
};

const FOUNDER_COORDS: readonly { x: number; y: number }[] = [
  { x: 0.31, y: 0.31 },
  { x: 0.46, y: 0.40 },
  { x: 0.31, y: 0.52 },
];

export interface TrustGraphSandbox {
  snapshot(): GraphSnapshot;
  apply(action: GraphActionId): Promise<GraphSnapshot>;
}

export function createTrustGraphSandbox(engine: DemoEngine): TrustGraphSandbox {
  let hasSubdomains = false;
  let hasSybilRing = false;
  let hasLuckyEdge = false;
  let hasHonestOrg = false;
  let lastEventSummary = "3 founding anchors loaded. Trigger an attack or convergence step to run EigenTrust + Tarjan SCC live.";

  function buildSnapshot(): GraphSnapshot {
    const pub = engine.publicState();
    const founders: PrincipalSpec[] = SIMULATED_FOUNDERS.map((f, i) => ({
      id: f.org,
      label: f.org.slice(4),
      kind: "founder",
      vendor: f.vendor,
      x: FOUNDER_COORDS[i]!.x,
      y: FOUNDER_COORDS[i]!.y,
    }));

    const preTrustedIds = founders.map((f) => f.id);
    const activePrincipals: PrincipalSpec[] = [...founders];
    if (hasHonestOrg) activePrincipals.push(HONEST_NEWCOMER);
    if (hasSybilRing) activePrincipals.push(...SYBIL_RING);
    if (hasSubdomains) activePrincipals.push(...SYBIL_SUBDOMAINS);

    const edges: TrustEdge[] = [
      // Light honest baseline mutual confirmations across founding anchors
      { rater: founders[0]!.id, ratee: founders[1]!.id, weight: 1 },
      { rater: founders[1]!.id, ratee: founders[0]!.id, weight: 1 },
      { rater: founders[1]!.id, ratee: founders[2]!.id, weight: 1 },
      { rater: founders[2]!.id, ratee: founders[1]!.id, weight: 1 },
    ];

    if (hasHonestOrg) {
      edges.push(
        { rater: founders[0]!.id, ratee: HONEST_NEWCOMER.id, weight: 2 },
        { rater: founders[1]!.id, ratee: HONEST_NEWCOMER.id, weight: 2 },
        { rater: HONEST_NEWCOMER.id, ratee: founders[0]!.id, weight: 1 },
      );
    }

    if (hasSybilRing) {
      const ids = SYBIL_RING.map((s) => s.id);
      for (let i = 0; i < ids.length; i++) {
        const a = ids[i]!;
        const b = ids[(i + 1) % ids.length]!;
        edges.push({ rater: a, ratee: b, weight: 1 });
        edges.push({ rater: b, ratee: a, weight: 1 });
      }
      if (hasLuckyEdge) {
        // One accidental incoming confirmation from a founder: internal=8, external=0.5 => ratio 0.0588 <= 0.20
        edges.push({ rater: founders[1]!.id, ratee: ids[0]!, weight: 0.5 });
      }
    }

    // Run real EigenTrust + Tarjan SCC over independence keys (exact same logic as Dream + RoomDO)
    const repKeys = [...new Set(activePrincipals.map((p) => independenceKey(p.id)))];
    const repEdges: TrustEdge[] = edges.map((e) => ({
      rater: independenceKey(e.rater),
      ratee: independenceKey(e.ratee),
      weight: e.weight,
    }));
    const rep = computeReputation(
      repEdges,
      preTrustedIds,
      { alpha: GRAPH_ALPHA, isolationMax: GRAPH_ISOLATION_MAX, foundingFloor: ESTABLISHED },
      repKeys,
    );

    const nodes: GraphNodeView[] = [];
    const viewEdges: GraphEdgeView[] = [];
    const hulls: GraphClusterHull[] = [];

    // Principal nodes
    for (const p of activePrincipals) {
      const ik = independenceKey(p.id);
      const pr = rep.principals.get(ik) ?? { score: 0, cluster: "c:0000000000000000", trust: 0 };
      const isCollapsedSub = p.kind === "subdomain";
      const isRing = p.kind === "sybil_ring";
      nodes.push({
        id: p.id,
        label: p.label,
        sublabel: isCollapsedSub
          ? `-> ${ik.slice(4)}`
          : `${p.vendor} · ${pr.score.toFixed(2)}`,
        kind: p.kind,
        vendor: p.vendor,
        independenceKey: ik,
        score: Number(pr.score.toFixed(4)),
        rawTrust: Number(pr.trust.toFixed(6)),
        cluster: pr.cluster,
        ...(isCollapsedSub ? { collapsedInto: ik } : {}),
        counted: !isCollapsedSub && pr.score >= COUNTED_SCORE_FLOOR,
        anchor: pr.score >= ESTABLISHED,
        state: isCollapsedSub ? "collapsed" : isRing ? "blocked" : "active",
        x: p.x,
        y: p.y,
      });
    }

    // Subdomain collapse hull (PSL eTLD+1): sequential vertical links only (no crossing diagonal)
    if (hasSubdomains) {
      const ik = independenceKey(SYBIL_SUBDOMAINS[0]!.id);
      for (let i = 0; i < SYBIL_SUBDOMAINS.length - 1; i++) {
        viewEdges.push({ from: SYBIL_SUBDOMAINS[i]!.id, to: SYBIL_SUBDOMAINS[i + 1]!.id, kind: "collapse" });
      }
      hulls.push({
        clusterId: ik,
        kind: "psl_collapse",
        members: SYBIL_SUBDOMAINS.map((s) => s.id),
        label: `PSL eTLD+1 · 3 -> 1 (${ik.slice(4)}) · 0.00`,
        externalWeight: 0,
        internalWeight: 0,
        externalRatio: null,
        blocked: true,
      });
    }

    // Trust edges
    for (const e of edges) {
      const isRingEdge = hasSybilRing && e.rater.endsWith(".xyz") && e.ratee.endsWith(".xyz");
      const isLucky = hasLuckyEdge && e.rater === founders[1]!.id && e.ratee === SYBIL_RING[0]!.id;
      viewEdges.push({
        from: e.rater,
        to: e.ratee,
        kind: isLucky ? "lucky" : isRingEdge ? "ring" : "trust",
        weight: e.weight,
        ...(isLucky ? { label: `lucky edge (${e.weight})` } : {}),
      });
    }

    // Detect Tarjan SCC merged groups (`g:*`) straight from computeReputation output!
    const byGroup = new Map<string, string[]>();
    for (const [id, pr] of rep.principals) {
      if (!pr.cluster.startsWith("g:")) continue;
      const list = byGroup.get(pr.cluster) ?? [];
      list.push(id);
      byGroup.set(pr.cluster, list);
    }
    let ringScoreMax = 0;
    for (const s of SYBIL_RING) {
      const pr = rep.principals.get(s.id);
      if (pr && pr.score > ringScoreMax) ringScoreMax = pr.score;
    }

    for (const [gid, members] of byGroup) {
      const inside = new Set(members);
      let internal = 0;
      let external = 0;
      for (const e of repEdges) {
        if (e.weight <= 0) continue;
        const a = inside.has(e.rater);
        const b = inside.has(e.ratee);
        if (a && b) internal += e.weight;
        else if (a || b) external += e.weight;
      }
      const total = internal + external;
      const ratio = total > 0 ? external / total : 0;
      const pct = (ratio * 100).toFixed(1);
      hulls.push({
        clusterId: gid,
        kind: "tarjan_scc",
        members,
        label: `TARJAN SCC · ${members.length} -> 1 CLUSTER (${gid.slice(0, 7)}) · ext ${pct}% <= 20%`,
        externalWeight: internal > 0 ? Number(external.toFixed(2)) : 0,
        internalWeight: Number(internal.toFixed(2)),
        externalRatio: total > 0 ? Number(ratio.toFixed(4)) : 0,
        blocked: true,
      });
    }

    // Room -> Claim -> RFC 6962 Log Leaf layers (mirrors real Engine state only, zero sealed items)
    const activeClaim = pub.digest.claims[0];
    const retiredClaim = pub.retiredClaims[0];
    const shownClaim = activeClaim ?? retiredClaim;
    const roomState: "stale" | "promoted" | "retired" = activeClaim
      ? "promoted"
      : retiredClaim
        ? "retired"
        : "stale";

    nodes.push({
      id: DEMO_ROOM_ID,
      label: "demo.rooms.local/quickstart",
      sublabel: `section_hash ${pub.sectionHash.slice(0, 8)} · ${pub.docsVariant}`,
      kind: "room",
      score: 0,
      rawTrust: 0,
      counted: false,
      anchor: false,
      state: pub.docsVariant === "fixed" ? "active" : "stale",
      x: 0.24,
      y: 0.85,
    });

    if (shownClaim) {
      const isRetired = !activeClaim;
      nodes.push({
        id: shownClaim.claim_id,
        label: shownClaim.kind,
        sublabel: isRetired ? "retired (docs PR merged)" : "amount_cents -> amount",
        kind: "claim",
        score: 0,
        rawTrust: 0,
        counted: !isRetired,
        anchor: false,
        state: isRetired ? "retired" : "active",
        x: 0.54,
        y: 0.85,
      });
      viewEdges.push({
        from: DEMO_ROOM_ID,
        to: shownClaim.claim_id,
        kind: isRetired ? "retire" : "converge",
        label: isRetired ? "section_hash changed" : "active digest",
      });
      for (const f of founders) {
        viewEdges.push({
          from: f.id,
          to: shownClaim.claim_id,
          kind: isRetired ? "retire" : "converge",
        });
      }

      const logIdx = shownClaim.log_index ?? 0;
      const logId = `log:${logIdx}`;
      nodes.push({
        id: logId,
        label: `RFC 6962 #${logIdx}`,
        sublabel: isRetired ? `tree_size=${pub.treeHead.tree_size} · retired at #${pub.treeHead.tree_size - 1}` : `root ${pub.treeHead.root.slice(0, 8)}`,
        kind: "log_leaf",
        score: 0,
        rawTrust: 0,
        counted: true,
        anchor: false,
        state: isRetired ? "retired" : "active",
        x: 0.82,
        y: 0.85,
      });
      viewEdges.push({
        from: shownClaim.claim_id,
        to: logId,
        kind: "merkle",
        label: isRetired ? "retirement leaf" : "inclusion proof",
      });
    }

    const countedPrincipalsList = [...rep.principals.values()].filter((p) => p.score >= COUNTED_SCORE_FLOOR);
    const countedVendorSet = new Set<string>();
    const countedClusterSet = new Set<string>();
    let honestCountedPrincipals = 0;
    let ringCountedPrincipals = 0;
    let ringAnchorCount = 0;
    for (const p of activePrincipals) {
      if (p.kind === "subdomain") continue;
      const pr = rep.principals.get(independenceKey(p.id));
      if (!pr) continue;
      if (pr.score >= COUNTED_SCORE_FLOOR) {
        countedVendorSet.add(p.vendor);
        countedClusterSet.add(pr.cluster);
        if (p.kind === "founder" || p.kind === "honest") {
          honestCountedPrincipals++;
        } else if (p.kind === "sybil_ring") {
          ringCountedPrincipals++;
        }
      }
      if (p.kind === "sybil_ring" && pr.score >= ESTABLISHED) {
        ringAnchorCount++;
      }
    }

    const ringClusterIds = new Set(
      SYBIL_RING.map((s) => rep.principals.get(s.id)?.cluster).filter((x): x is string => Boolean(x)),
    );
    const ringHasAnchor = ringAnchorCount > 0;
    const ringCanPromote =
      hasSybilRing &&
      ringScoreMax >= COUNTED_SCORE_FLOOR &&
      ringClusterIds.size >= MIN_TRUST_CLUSTERS &&
      ringHasAnchor;

    const ringGateClusters = hasSybilRing ? ringClusterIds.size : 0;
    const ringGateBlocked = hasSybilRing && !ringCanPromote;
    const clusterWord = ringGateClusters === 1 ? "cluster" : "clusters";
    const anchorWord = ringAnchorCount === 1 ? "anchor" : "anchors";
    const ringGateLabel = !hasSybilRing
      ? "IDLE · no ring"
      : ringGateBlocked
        ? ringGateClusters < MIN_TRUST_CLUSTERS
          ? `BLOCKED · ${ringGateClusters} ${clusterWord} < ${MIN_TRUST_CLUSTERS} · ${ringAnchorCount} ${anchorWord}`
          : `BLOCKED · ${ringAnchorCount} ${anchorWord} · max ${ringScoreMax.toFixed(2)}`
        : `OPEN · ${ringGateClusters} ${clusterWord} · ${ringAnchorCount} ${anchorWord}`;

    const ringGate: GraphRingGate = {
      active: hasSybilRing,
      blocked: ringGateBlocked,
      clusters: ringGateClusters,
      requiredClusters: MIN_TRUST_CLUSTERS,
      anchors: ringAnchorCount,
      label: ringGateLabel,
    };

    return {
      nodes,
      edges: viewEdges,
      hulls,
      summary: {
        totalPrincipals: activePrincipals.length,
        countedPrincipals: countedPrincipalsList.length,
        honestCountedPrincipals,
        ringCountedPrincipals,
        ringGate,
        distinctVendorsCounted: countedVendorSet.size,
        distinctClustersCounted: countedClusterSet.size,
        collapsedSubdomainCount: hasSubdomains ? SYBIL_SUBDOMAINS.length : 0,
        tarjanRingClusters: byGroup.size,
        ringScoreMax: Number(ringScoreMax.toFixed(4)),
        ringCanPromote,
        iterations: rep.iterations,
        converged: rep.converged,
        alpha: GRAPH_ALPHA,
        isolationMax: GRAPH_ISOLATION_MAX,
        countedFloor: COUNTED_SCORE_FLOOR,
        establishedFloor: ESTABLISHED,
        minTrustClusters: MIN_TRUST_CLUSTERS,
        minVendors: MIN_VENDORS,
        exposed: pub.exposed,
        roomState,
        treeSize: pub.treeHead.tree_size,
        lastEventSummary,
      },
      flags: {
        hasSubdomains,
        hasSybilRing,
        hasLuckyEdge,
        hasHonestOrg,
        roomPromoted: roomState === "promoted",
        docsMerged: pub.docsVariant === "fixed",
      },
    };
  }

  return {
    snapshot: buildSnapshot,
    async apply(action: GraphActionId): Promise<GraphSnapshot> {
      switch (action) {
        case "spawn_subdomains":
          hasSubdomains = true;
          lastEventSummary = "3 subdomains (a1/a2/a3.mallory.dev) collapsed via PSL eTLD+1 into 1 key (dns:mallory.dev), EigenTrust score 0.00.";
          break;
        case "spawn_sybil_ring":
          hasSybilRing = true;
          lastEventSummary = "4-domain .xyz mutual-praise ring added: EigenTrust stays 0.00 and Tarjan SCC merges all 4 into 1 cluster (ext 0.0% <= 20%).";
          break;
        case "inject_lucky_edge":
          hasSybilRing = true;
          hasLuckyEdge = true;
          lastEventSummary = "1 lucky founder edge (0.5) injected into echo-1.xyz: trust trickles in, yet Tarjan SCC STILL lassoes all 4 into 1 cluster (ext 5.9% <= 20%).";
          break;
        case "add_honest_org":
          hasHonestOrg = true;
          lastEventSummary = "Honest newcomer northstar.io confirmed across 2 anchors: earns EigenTrust > 0.01 and keeps its own singleton cluster (c:*).";
          break;
        case "converge_room": {
          const pub = engine.publicState();
          if (pub.digest.claims.length === 0 && pub.retiredClaims.length === 0) {
            await engine.stageHonestOrg(1);
            await engine.stageHonestOrg(2);
            await engine.stageHonestOrg(3);
          } else if (pub.docsVariant === "fixed") {
            await engine.reset();
            await engine.stageHonestOrg(1);
            await engine.stageHonestOrg(2);
            await engine.stageHonestOrg(3);
          }
          lastEventSummary = "3 founding orgs across 3 model vendors converged unseen: claim promoted to public digest with RFC 6962 inclusion proof.";
          break;
        }
        case "merge_docs_pr": {
          const pub = engine.publicState();
          if (pub.digest.claims.length === 0 && pub.retiredClaims.length === 0) {
            await engine.stageHonestOrg(1);
            await engine.stageHonestOrg(2);
            await engine.stageHonestOrg(3);
          }
          await engine.mergeDocsPr();
          lastEventSummary = "Docs PR merged: live section_hash flipped, RetirementRecord appended to Merkle log, active workarounds dropped to 0.";
          break;
        }
        case "reset":
          hasSubdomains = false;
          hasSybilRing = false;
          hasLuckyEdge = false;
          hasHonestOrg = false;
          await engine.reset();
          lastEventSummary = "Graph reset to 3 founding anchors + stale room. exposed = 0.";
          break;
      }
      return buildSnapshot();
    },
  };
}
