/**
 * Bi-temporal claim graph (spec section 8, "Graph store"), Graphiti-style: facts are invalidated
 * (t_invalid set), never deleted. Every node records its origin; only `converged` and
 * sandbox-verified `dreamed` claim nodes are ever served.
 */

export type NodeType = "Page" | "ErrorSignature" | "Symbol" | "PackageVersion" | "Claim" | "Principal";
export const NODE_TYPES: readonly NodeType[] = ["Page", "ErrorSignature", "Symbol", "PackageVersion", "Claim", "Principal"];

/**
 * Spec edges plus two extensions, both Claim -> Principal and raw material for the nightly reputation graph:
 *  - `receipt_by`: a receipt a principal filed about a claim (one valid edge per pair: the latest `at` wins, N7);
 *  - `co_converged` (N1): a promotion candidate, an uncounted org that staged the same fix before promotion. Never
 *    served, never a converged_by principal; receipts on the claim rate it with a discounted share.
 */
export type EdgeType =
  | "fixes"
  | "applies_to"
  | "observed_on"
  | "converged_by"
  | "supersedes"
  | "contradicts"
  | "derived_from"
  | "receipt_by"
  | "co_converged";
export const EDGE_TYPES: readonly EdgeType[] = [
  "fixes",
  "applies_to",
  "observed_on",
  "converged_by",
  "supersedes",
  "contradicts",
  "derived_from",
  "receipt_by",
  "co_converged",
];

export type Origin = "observed" | "converged" | "dreamed";
export const ORIGINS: readonly Origin[] = ["observed", "converged", "dreamed"];

export type Props = Record<string, unknown>;

export interface GraphNode {
  id: string;
  type: NodeType;
  origin: Origin;
  props: Props;
  /** ms since epoch. */
  t_valid: number;
  /** null while the node is valid. Set once; never cleared. */
  t_invalid: number | null;
  /** A dreamed claim passed a sandbox probe. Meaningless for other nodes. */
  sandbox_verified: boolean;
}

export interface GraphEdge {
  id: string;
  type: EdgeType;
  src: string;
  dst: string;
  props: Props;
  t_valid: number;
  t_invalid: number | null;
}

export interface NewNode {
  id: string;
  type: NodeType;
  origin: Origin;
  props?: Props;
  t_valid: number;
}

export interface NewEdge {
  /** Deterministic id (see edgeId) so replays are idempotent. */
  id: string;
  type: EdgeType;
  src: string;
  dst: string;
  props?: Props;
  t_valid: number;
}

export interface TemporalQuery {
  /** Include invalidated rows. Default false (only currently valid rows). */
  includeInvalid?: boolean;
  /** As-of query: rows valid at this instant (t_valid <= at < t_invalid). Overrides the default. */
  at?: number;
}
export interface EdgeQuery extends TemporalQuery {
  type?: EdgeType;
}
export interface NodeQuery extends TemporalQuery {
  origin?: Origin;
}

export interface GraphStore {
  /** Insert; if the id exists, shallow-merge props and keep origin / t_valid. Throws on type mismatch. */
  upsertNode(n: NewNode): Promise<GraphNode>;
  getNode(id: string): Promise<GraphNode | null>;
  /** Shallow-merge props into an existing node (no-op for unknown ids). */
  patchNodeProps(id: string, patch: Props): Promise<void>;
  /** Set t_invalid on the node and on every incident edge that is still valid. Never deletes. */
  invalidateNode(id: string, at: number): Promise<boolean>;
  /** Mark a dreamed claim as verified by a sandbox probe (it becomes servable). */
  markSandboxVerified(id: string): Promise<void>;
  /** Idempotent on edge id. */
  addEdge(e: NewEdge): Promise<GraphEdge>;
  invalidateEdge(id: string, at: number): Promise<boolean>;
  edgesFrom(id: string, q?: EdgeQuery): Promise<GraphEdge[]>;
  edgesTo(id: string, q?: EdgeQuery): Promise<GraphEdge[]>;
  nodesByType(type: NodeType, q?: NodeQuery): Promise<GraphNode[]>;
  /** Claim nodes that may be served: valid and (origin converged, or dreamed and sandbox verified). */
  servedClaims(at?: number): Promise<GraphNode[]>;
  /** True if the idempotency key was recorded by markApplied. */
  hasApplied(key: string): Promise<boolean>;
  /** Record an idempotency key. Returns true the first time, false if it was already recorded. */
  markApplied(key: string, at: number): Promise<boolean>;
  /** Read a mutable store metadata value (optional on minimal custom stores). */
  getMeta?(key: string): Promise<string | null>;
  /** Write a mutable store metadata value (optional on minimal custom stores). */
  setMeta?(key: string, value: string): Promise<void>;
}

/** Deterministic edge id. `extra` distinguishes parallel edges (for example several receipts). */
export function edgeId(type: EdgeType, src: string, dst: string, tValid: number, extra = ""): string {
  return `${type}|${src}|${dst}|${tValid}${extra ? "|" + extra : ""}`;
}

/** Node ids. */
export const nodeIds = {
  page: (room: string) => `page:${room}`,
  sig: (errorSig: string) => `sig:${errorSig}`,
  symbol: (symbol: string) => `sym:${symbol}`,
  packageVersion: (room: string, versionRange: string) => `pv:${room}@${versionRange}`,
  claim: (claimId: string) => `clm:${claimId}`,
  principal: (org: string) => `org:${org}`,
} as const;
