/** Pure per-room state: digest, claim state overrides, presence. Produces the panel view. */

import { ROUTES, roomRoute, type ClaimStateChange, type Digest, type DigestEntry } from "@cm/shared";
import { describeFix } from "./digest";
import type { ConnStatus, PanelView, ViewClaim } from "./protocol";

export interface RoomState {
  room: string | null;
  status: ConnStatus;
  people: number;
  agents: number;
  digest: Digest | null;
  /** Entries remembered while their state overrides exist (digest serves only active claims). */
  known: Map<string, DigestEntry>;
  states: Map<string, ClaimStateChange>;
  visible: Set<string>;
  error: string | null;
  gateway: string | null;
}

export function emptyState(): RoomState {
  return {
    room: null, status: "idle", people: 0, agents: 0, digest: null, known: new Map(), states: new Map(),
    visible: new Set(), error: null, gateway: null,
  };
}

export function applyDigest(s: RoomState, d: Digest): void {
  s.digest = d;
  const present = new Set<string>();
  for (const e of d.claims) {
    present.add(e.claim_id);
    s.known.set(e.claim_id, e);
    // Digest lists active claims only: a state override from before this version is superseded.
    s.states.delete(e.claim_id);
  }
  for (const id of [...s.known.keys()]) {
    if (!present.has(id) && !s.states.has(id)) s.known.delete(id);
  }
}

export function applyClaimState(s: RoomState, id: string, st: ClaimStateChange): void {
  s.states.set(id, st);
}

/** Only http(s) gateway bases are accepted; returns the origin+path without trailing slash or null. */
export function normalizeGateway(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")))
      return null;
    if (u.username || u.password) return null;
    return (u.origin + u.pathname).replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function wsUrl(gateway: string, room: string): string {
  const base = gateway.replace(/^http/, "ws");
  return base + roomRoute(ROUTES.ws, room);
}
export function ticketUrl(gateway: string, room: string): string {
  return gateway + roomRoute(ROUTES.wsTicket, room);
}
export function digestUrl(gateway: string, room: string, version: number): string {
  return `${gateway}${roomRoute(ROUTES.digest, room)}?v=${version}`;
}

export function buildView(s: RoomState): PanelView {
  const claims: ViewClaim[] = [];
  const ids = new Set<string>([...(s.digest?.claims ?? []).map((c) => c.claim_id), ...s.states.keys()]);
  for (const id of ids) {
    const e = s.known.get(id);
    if (!e) continue;
    const st = s.states.get(id) ?? "active";
    claims.push({
      claim_id: e.claim_id,
      summary: describeFix(e),
      kind: e.kind,
      state: st,
      principals: e.principals,
      vendors: e.vendors,
      version_range: e.version_range,
      on_screen: s.visible.has(e.section_hash),
      log_index: e.log_index,
      log_entry_url: s.gateway ? `${s.gateway}${ROUTES.logEntry.replace(":index", String(e.log_index))}` : null,
      log_proof_url: s.gateway ? `${s.gateway}${ROUTES.logProof}?claim=${encodeURIComponent(e.claim_id)}` : null,
    });
  }
  // On-screen claims first, then live before demoted.
  const rank = (c: ViewClaim) => (c.on_screen ? 0 : 4) + (c.state === "active" ? 0 : c.state === "retired" ? 2 : 1);
  claims.sort((a, b) => rank(a) - rank(b) || a.claim_id.localeCompare(b.claim_id));
  return {
    type: "view",
    room: s.room,
    status: s.status,
    people: s.people,
    agents: s.agents,
    total_claims: claims.length,
    digest_version: s.digest?.digest_version ?? 0,
    claims,
    error: s.error,
  };
}
