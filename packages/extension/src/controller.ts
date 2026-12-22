/**
 * Service-worker logic with all I/O injected. Owns ONE RoomConnection at a time (the active tab's room),
 * the digest cache and the view pushed to side panels.
 */

import type { Digest, PresenceState, ServerMessage } from "@cm/shared";
import { RoomConnection, realClock, type Clock, type SocketLike } from "./connection";
import { parseDigest } from "./digest";
import type { PanelView } from "./protocol";
import {
  applyClaimState, applyDigest, buildView, digestUrl, emptyState, normalizeGateway, ticketUrl, wsUrl, type RoomState,
} from "./roomState";

export interface KV {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export interface Config {
  gatewayUrl: string;
  token: string;
}
export const CONFIG_KEY = "cm_config";
export const digestKey = (room: string) => `digest:${room}`;

/** Presence goes idle after this long without a page report from the active tab. */
export const IDLE_AFTER_MS = 2 * 60 * 1000;
/** Base delay and retry cap when ?v=N returns an older digest or transient miss (R9). */
export const STALE_RETRY_MS = 500;
export const MAX_STALE_RETRIES = 3;

export interface Deps {
  local: KV;
  session: KV;
  fetch: (
    url: string,
    init: { method?: "GET" | "POST"; headers: Record<string, string>; body?: string },
  ) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
  createSocket: (url: string) => SocketLike;
  roomIdForUrl: (url: string) => string | null;
  clock?: Clock;
}

interface TabInfo {
  room: string;
  sections: Set<string>;
}

export class Controller {
  private readonly clock: Clock;
  private state: RoomState = emptyState();
  private conn: RoomConnection | null = null;
  private tabs = new Map<number, TabInfo>();
  private activeTab: number | null = null;
  private config: Config | null = null;
  private listeners = new Set<(v: PanelView) => void>();
  private idleTimer: unknown = null;
  private retryTimer: unknown = null;
  private fetching = false;
  private refetchVersion = -1;
  private generation = 0;

  constructor(private readonly d: Deps) {
    this.clock = d.clock ?? realClock;
  }

  subscribe(fn: (v: PanelView) => void): () => void {
    this.listeners.add(fn);
    fn(this.view());
    return () => this.listeners.delete(fn);
  }

  view(): PanelView {
    return buildView(this.state);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      this.clock.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  async loadConfig(): Promise<void> {
    const raw = await this.d.local.get(CONFIG_KEY);
    this.config = parseConfig(raw);
    // Force a rebuild: gateway or token may have changed under the same room.
    this.conn?.stop();
    this.conn = null;
    this.clearRetryTimer();
    this.state = emptyState();
    await this.syncRoom();
  }

  /** Content script report. Ignored when the URL is not allowlisted. */
  async handlePage(tabId: number, url: string, sections: string[], tabActive: boolean): Promise<void> {
    const room = this.d.roomIdForUrl(url);
    if (!room) {
      this.tabs.delete(tabId);
      if (this.activeTab === tabId) await this.syncRoom();
      return;
    }
    this.tabs.set(tabId, { room, sections: new Set(sections.filter((s) => /^[0-9a-f]{64}$/.test(s)).slice(0, 500)) });
    if (tabActive) this.activeTab = tabId;
    if (this.activeTab === tabId) {
      await this.syncRoom();
      this.touchActivity();
    }
  }

  async setActiveTab(tabId: number | null): Promise<void> {
    this.activeTab = tabId;
    await this.syncRoom();
  }

  async tabClosed(tabId: number): Promise<void> {
    this.tabs.delete(tabId);
    if (this.activeTab === tabId) {
      this.activeTab = null;
      await this.syncRoom();
    }
  }

  private touchActivity(): void {
    this.conn?.setPresence("reading");
    if (this.idleTimer !== null) this.clock.clearTimeout(this.idleTimer);
    this.idleTimer = this.clock.setTimeout(() => this.conn?.setPresence("idle" satisfies PresenceState), IDLE_AFTER_MS);
  }

  private desiredRoom(): string | null {
    const t = this.activeTab === null ? undefined : this.tabs.get(this.activeTab);
    return t?.room ?? null;
  }

  private async syncRoom(): Promise<void> {
    const gen = ++this.generation;
    const room = this.desiredRoom();
    const gateway = normalizeGateway(this.config?.gatewayUrl);
    const configured = !!(gateway && this.config?.token);
    const t = this.activeTab === null ? undefined : this.tabs.get(this.activeTab);
    const visible = t?.sections ?? new Set<string>();

    const sameRoom = room === this.state.room && gateway === this.state.gateway;
    if (!sameRoom || !configured) {
      this.conn?.stop();
      this.conn = null;
      if (this.idleTimer !== null) this.clock.clearTimeout(this.idleTimer);
      this.idleTimer = null;
      this.clearRetryTimer();
      this.state = emptyState();
      this.state.room = room;
      this.state.gateway = gateway;
      this.refetchVersion = -1;
      if (room && !configured) this.state.status = "unconfigured";
      if (room && configured) {
        const cached = parseDigest(await this.d.session.get(digestKey(room)));
        if (gen !== this.generation) return; // superseded while awaiting storage
        if (cached && cached.room === room) applyDigest(this.state, cached);
      }
    }
    this.state.visible = visible;
    if (room && configured && !this.conn && gateway && this.config) {
      const token = this.config.token;
      this.conn = new RoomConnection({
        url: wsUrl(gateway, room) + "?kind=extension",
        token,
        getTicket: async () => {
          try {
            const res = await this.d.fetch(ticketUrl(gateway, room), {
              method: "POST",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: "{}",
            });
            if (!res.ok) return null;
            const t = (await res.json()) as { ticket?: unknown };
            return typeof t?.ticket === "string" ? t.ticket : null;
          } catch {
            return null;
          }
        },
        clock: this.clock,
        createSocket: this.d.createSocket,
        lastDigestVersion: () => this.state.digest?.digest_version ?? 0,
        onStatus: (s) => {
          this.state.status = s;
          if (s === "unauthorized") this.state.error = "Gateway rejected the agent token";
          this.emit();
        },
        onMessage: (m) => this.onServerMessage(m),
        onOpen: () => {
          this.state.error = null;
          if (!this.state.digest) void this.refreshDigest(0);
        },
      });
      this.conn.start();
    }
    this.emit();
  }

  /** Test/diagnostic hook. */
  onServerMessage(m: ServerMessage): void {
    switch (m.type) {
      case "presence_summary":
        this.state.people = m.people;
        this.state.agents = m.agents;
        break;
      case "claim_state":
        applyClaimState(this.state, m.claim_id, m.state);
        break;
      case "digest_changed":
        if (m.digest_version > (this.state.digest?.digest_version ?? 0)) void this.refreshDigest(m.digest_version);
        break;
      default:
        break;
    }
    this.emit();
  }

  /** Refetch through the gateway cache (?v=<version>), validate, cache in session storage. */
  async refreshDigest(version: number, attempt = 0): Promise<void> {
    const room = this.state.room;
    const gateway = this.state.gateway;
    const token = this.config?.token;
    if (!room || !gateway || !token) return;
    if (this.fetching && this.refetchVersion >= version) return;
    this.clearRetryTimer();
    this.fetching = true;
    this.refetchVersion = version;
    const gen = this.generation;
    let shouldScheduleRetry = false;
    try {
      const res = await this.d.fetch(digestUrl(gateway, room, version), { headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error("digest fetch failed");
      const digest: Digest | null = parseDigest(await res.json());
      if (!digest || digest.room !== room) throw new Error("bad digest");
      if (this.state.room !== room || gen !== this.generation) return; // room changed while fetching
      if (digest.digest_version >= (this.state.digest?.digest_version ?? 0)) {
        applyDigest(this.state, digest);
        await this.d.session.set(digestKey(room), digest);
      }
      if (version > 0 && digest.digest_version < version) {
        if (attempt < MAX_STALE_RETRIES) {
          shouldScheduleRetry = true;
        } else {
          this.state.error = "Could not refresh claims; showing cached data";
        }
      } else {
        this.state.error = null;
      }
    } catch {
      if (this.state.room === room && gen === this.generation) {
        this.state.error = "Could not refresh claims; showing cached data";
        if (version > 0 && attempt < MAX_STALE_RETRIES) shouldScheduleRetry = true;
      }
    } finally {
      this.fetching = false;
      if (shouldScheduleRetry && this.state.room === room && gen === this.generation) {
        this.retryTimer = this.clock.setTimeout(() => {
          this.retryTimer = null;
          if (this.state.room === room && gen === this.generation && (this.state.digest?.digest_version ?? 0) < version) {
            void this.refreshDigest(version, attempt + 1);
          }
        }, STALE_RETRY_MS * (attempt + 1));
      }
      this.emit();
    }
  }

  private emit(): void {
    const v = this.view();
    for (const l of this.listeners) l(v);
  }
}

export function parseConfig(raw: unknown): Config | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.gatewayUrl !== "string" || typeof o.token !== "string" || !o.token) return null;
  return { gatewayUrl: o.gatewayUrl, token: o.token };
}
