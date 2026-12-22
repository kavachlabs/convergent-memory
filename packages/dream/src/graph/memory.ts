import type {
  EdgeQuery,
  GraphEdge,
  GraphNode,
  GraphStore,
  NewEdge,
  NewNode,
  NodeQuery,
  NodeType,
  Props,
  TemporalQuery,
} from "./types";

function visible(row: { t_valid: number; t_invalid: number | null }, q: TemporalQuery | undefined): boolean {
  if (q?.includeInvalid) return true;
  if (q?.at !== undefined) return row.t_valid <= q.at && (row.t_invalid === null || row.t_invalid > q.at);
  return row.t_invalid === null;
}

const clone = <T>(v: T): T => structuredClone(v);

/** In-memory adapter (tests, local dev). Same semantics as the SQL adapters. */
export class MemoryGraphStore implements GraphStore {
  private nodes = new Map<string, GraphNode>();
  private edges = new Map<string, GraphEdge>();
  private applied = new Map<string, number>();
  private meta = new Map<string, string>();

  async upsertNode(n: NewNode): Promise<GraphNode> {
    const existing = this.nodes.get(n.id);
    if (existing) {
      if (existing.type !== n.type) throw new Error(`node ${n.id} exists with type ${existing.type}, not ${n.type}`);
      Object.assign(existing.props, clone(n.props ?? {}));
      return clone(existing);
    }
    const node: GraphNode = {
      id: n.id,
      type: n.type,
      origin: n.origin,
      props: clone(n.props ?? {}),
      t_valid: n.t_valid,
      t_invalid: null,
      sandbox_verified: false,
    };
    this.nodes.set(n.id, node);
    return clone(node);
  }

  async getNode(id: string): Promise<GraphNode | null> {
    const n = this.nodes.get(id);
    return n ? clone(n) : null;
  }

  async patchNodeProps(id: string, patch: Props): Promise<void> {
    const n = this.nodes.get(id);
    if (n) Object.assign(n.props, clone(patch));
  }

  async invalidateNode(id: string, at: number): Promise<boolean> {
    const n = this.nodes.get(id);
    if (!n) return false;
    let changed = false;
    if (n.t_invalid === null) {
      n.t_invalid = at;
      changed = true;
    }
    for (const e of this.edges.values()) {
      if ((e.src === id || e.dst === id) && e.t_invalid === null) e.t_invalid = at;
    }
    return changed;
  }

  async markSandboxVerified(id: string): Promise<void> {
    const n = this.nodes.get(id);
    if (n) n.sandbox_verified = true;
  }

  async addEdge(e: NewEdge): Promise<GraphEdge> {
    const existing = this.edges.get(e.id);
    if (existing) return clone(existing);
    const edge: GraphEdge = {
      id: e.id,
      type: e.type,
      src: e.src,
      dst: e.dst,
      props: clone(e.props ?? {}),
      t_valid: e.t_valid,
      t_invalid: null,
    };
    this.edges.set(e.id, edge);
    return clone(edge);
  }

  async invalidateEdge(id: string, at: number): Promise<boolean> {
    const e = this.edges.get(id);
    if (!e || e.t_invalid !== null) return false;
    e.t_invalid = at;
    return true;
  }

  private select(side: "src" | "dst", id: string, q?: EdgeQuery): GraphEdge[] {
    return [...this.edges.values()]
      .filter((e) => e[side] === id && (!q?.type || e.type === q.type) && visible(e, q))
      .sort((a, b) => a.t_valid - b.t_valid || a.id.localeCompare(b.id))
      .map(clone);
  }
  async edgesFrom(id: string, q?: EdgeQuery): Promise<GraphEdge[]> {
    return this.select("src", id, q);
  }
  async edgesTo(id: string, q?: EdgeQuery): Promise<GraphEdge[]> {
    return this.select("dst", id, q);
  }

  async nodesByType(type: NodeType, q?: NodeQuery): Promise<GraphNode[]> {
    return [...this.nodes.values()]
      .filter((n) => n.type === type && (!q?.origin || n.origin === q.origin) && visible(n, q))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(clone);
  }

  async servedClaims(at?: number): Promise<GraphNode[]> {
    const all = await this.nodesByType("Claim", at === undefined ? undefined : { at });
    return all.filter(isServable);
  }

  async hasApplied(key: string): Promise<boolean> {
    return this.applied.has(key);
  }
  async markApplied(key: string, at: number): Promise<boolean> {
    if (this.applied.has(key)) return false;
    this.applied.set(key, at);
    return true;
  }
  async getMeta(key: string): Promise<string | null> {
    return this.meta.get(key) ?? null;
  }
  async setMeta(key: string, value: string): Promise<void> {
    this.meta.set(key, value);
  }
}

/** The serving rule: converged, or dreamed and sandbox-verified. Observed is never served. */
export function isServable(n: GraphNode): boolean {
  if (n.type !== "Claim") return false;
  if (n.origin === "converged") return true;
  return n.origin === "dreamed" && n.sandbox_verified;
}
