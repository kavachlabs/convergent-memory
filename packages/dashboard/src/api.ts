/**
 * Dashboard data sources. ALL assumptions about response shapes live here.
 *
 *  - GET /v1/metrics                  OPERATOR ONLY (Authorization: Bearer <METRICS_TOKEN>, read-only; never ADMIN_TOKEN): gateway counters
 *                                     (isolate scope). Without a metrics token (pasted in, sessionStorage) the dashboard never calls it and
 *                                     shows only the public per-room views below.
 *  - GET /v1/rooms/{roomId}/metrics   RoomMetrics (@cm/shared): counts only, computed by the Room DO from
 *                                     promoted claims, receipts, presence and the exposure invariant.
 *
 * Privacy (spec section 6 rule 1): nothing here describes staging per room. There is no per-room staged
 * count, no staged claim content and no per-agent serve record anywhere in these shapes; parsers drop
 * every field they do not know.
 */
import { ROUTES, roomRoute, type PromotedState, type RoomMetrics } from "@cm/shared";

export interface GatewayMetrics {
  scope: string;
  since: number;
  uptime_ms: number;
  counters: Record<string, number>;
  cache_hit_rate: number | null;
}

export interface RoomView extends RoomMetrics {
  /** Rooms of the public "Poison the room" board (demo origin). */
  sandbox: boolean;
}

export interface SeriesPoint {
  t: number;
  lookups: number;
  stages: number;
}

export interface DashboardSnapshot {
  generated_at: number;
  /** Operator counters; null when no admin token was supplied (public views only). */
  gateway: GatewayMetrics | null;
  rooms: RoomView[];
  /** Built client-side from successive counter samples (lookups / accepted stage writes per interval). */
  series: SeriesPoint[];
}

/** The poison board covers the demo origin's rooms only, never production rooms. */
export const SANDBOX_ROOM_PREFIX = "web:demo.rooms.local/";
export const isSandboxRoom = (id: string): boolean => id.startsWith(SANDBOX_ROOM_PREFIX);

// ---------------------------------------------------------------------------------------------
// Parsing (defensive: the shape comes over the network)
// ---------------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown, path: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`metrics: ${path} must be a finite number`);
  return v;
};
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const str = (v: unknown, path: string): string => {
  if (typeof v !== "string") throw new Error(`metrics: ${path} must be a string`);
  return v;
};
const obj = (v: unknown, path: string): Obj => {
  if (!isObj(v)) throw new Error(`metrics: ${path} must be an object`);
  return v;
};

const STATES: readonly PromotedState[] = ["active", "contested", "stale_reverify", "retired"];

export function parseGatewayMetrics(input: unknown): GatewayMetrics {
  const o = obj(input, "root");
  const c = obj(o["counters"], "counters");
  const counters: Record<string, number> = {};
  for (const [k, v] of Object.entries(c)) if (/^[a-z_]{1,40}$/.test(k)) counters[k] = count(v);
  const rate = o["cache_hit_rate"];
  return {
    scope: str(o["scope"], "scope"),
    since: num(o["since"], "since"),
    uptime_ms: count(o["uptime_ms"]),
    counters,
    cache_hit_rate: typeof rate === "number" && rate >= 0 && rate <= 1 ? rate : null,
  };
}

export function parseRoomMetrics(input: unknown): RoomView {
  const r = obj(input, "room");
  const claims = obj(r["claims"], "claims");
  const receipts = isObj(r["receipts"]) ? r["receipts"] : {};
  const presence = isObj(r["presence"]) ? r["presence"] : {};
  const exposure = obj(r["exposure"], "exposure");
  const room = str(r["room"], "room");
  return {
    room,
    sandbox: isSandboxRoom(room),
    digest_version: count(r["digest_version"]),
    claims: {
      active: count(claims["active"]),
      contested: count(claims["contested"]),
      stale_reverify: count(claims["stale_reverify"]),
      retired: count(claims["retired"]),
    },
    receipts: { resolved: count(receipts["resolved"]), failed: count(receipts["failed"]) },
    presence: { people: count(presence["people"]), agents: count(presence["agents"]) },
    agents_seen_week: count(r["agents_seen_week"]),
    recent: arr(r["recent"]).slice(0, 20).map((e, i) => {
      const q = obj(e, `recent[${i}]`);
      const state = q["state"];
      if (!STATES.includes(state as PromotedState)) throw new Error(`metrics: recent[${i}].state invalid`);
      return {
        claim_id: str(q["claim_id"], "claim_id"),
        kind: str(q["kind"], "kind") as RoomMetrics["recent"][number]["kind"],
        state: state as PromotedState,
        log_index: typeof q["log_index"] === "number" ? q["log_index"] : null,
        promoted_at: count(q["promoted_at"]),
      };
    }),
    exposure: {
      digests_built: count(exposure["digests_built"]),
      entries_checked: count(exposure["entries_checked"]),
      exposed: num(exposure["exposed"], "exposure.exposed"),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Data source selection and fetching
// ---------------------------------------------------------------------------------------------

export type Source = { kind: "mock" } | { kind: "gateway"; base: string; rooms: string[] };

const UNSAFE_GATEWAY_RE = /[\s\x00-\x1f\x7f;|&`$"'<>\\?#]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i;

function normalizeGateway(raw: string | null, origin: string): string {
  const fallback = origin.replace(/\/+$/, "");
  if (!raw || UNSAFE_GATEWAY_RE.test(raw)) return fallback;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fallback;
  }
  if (url.username || url.password || url.search || url.hash) return fallback;
  const ok =
    url.protocol === "https:" ||
    (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1"));
  if (!ok) return fallback;
  return (url.origin + url.pathname).replace(/\/+$/, "");
}

/**
 * `?mock=1` selects mock data; `?gateway=https://host` selects a gateway (default: same origin);
 * `?rooms=a,b` lists the (allowlisted) rooms to watch. The gateway no longer publishes a list of rooms that were
 * read, so the rooms to watch always come from the user. The operator token never comes from the URL: it is pasted
 * into the page and kept in sessionStorage (adminToken.ts).
 */
export function resolveSource(search: string, origin: string): Source {
  const p = new URLSearchParams(search);
  if (p.get("mock") === "1") return { kind: "mock" };
  const rooms = (p.get("rooms") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return { kind: "gateway", base: normalizeGateway(p.get("gateway"), origin), rooms };
}

export const MAX_ROOMS = 50;

export async function fetchDashboard(
  base: string,
  extraRooms: readonly string[] = [],
  prev: DashboardSnapshot | null = null,
  f: typeof fetch = fetch,
  now = Date.now(),
  adminToken?: string,
): Promise<DashboardSnapshot> {
  let gateway: GatewayMetrics | null = null;
  if (adminToken) {
    const res = await f(`${base}${ROUTES.metrics}`, { headers: { authorization: `Bearer ${adminToken}` } });
    if (!res.ok) throw new Error(`GET ${ROUTES.metrics} returned ${res.status}${res.status === 404 || res.status === 401 ? " (operator token rejected or metrics disabled)" : ""}`);
    gateway = parseGatewayMetrics(await res.json());
  }
  const ids = [...new Set([...extraRooms, ...(prev?.rooms.map((r) => r.room) ?? [])])].slice(0, MAX_ROOMS);
  const rooms = (
    await Promise.all(
      ids.map(async (id) => {
        try {
          const r = await f(`${base}${roomRoute(ROUTES.roomMetrics, id)}`);
          return r.ok ? parseRoomMetrics(await r.json()) : null;
        } catch {
          return null;
        }
      }),
    )
  ).filter((r): r is RoomView => r !== null);
  return { generated_at: now, gateway, rooms, series: nextSeries(prev, gateway, now) };
}

/** Append one interval to the client-side series from counter deltas (max 120 points). */
export function nextSeries(prev: DashboardSnapshot | null, g: GatewayMetrics | null, now: number): SeriesPoint[] {
  const cur = prev?.series ?? [];
  if (!g || !prev?.gateway || prev.gateway.since !== g.since) return cur.slice(-120); // first sample or isolate restarted
  const series = cur.slice(-119);
  const d = (k: string) => Math.max(0, (g.counters[k] ?? 0) - (prev.gateway!.counters[k] ?? 0));
  const lastT = series.at(-1)?.t ?? -Infinity;
  const t = now > lastT ? now : lastT + 1;
  series.push({ t, lookups: d("digest_requests") + d("mcp_lookups"), stages: d("stage_accepted") });
  return series;
}
