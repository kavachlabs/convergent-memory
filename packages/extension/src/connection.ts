/**
 * RoomConnection: one WebSocket to a room, with jittered reconnect + resume and coalesced presence.
 * All environment (socket, timers, clock, randomness) is injected so the state machine is unit-testable.
 * Authentication: a fresh single-use ticket (POST .../ws-ticket with the bearer token) is fetched before
 * EVERY connect and appended as ?ticket=; the agent token itself only travels in the hello frame, never in a
 * URL. (Same protocol as @cm/client-core roomSocket; this class adds the extension's presence coalescing.)
 */

import {
  PRESENCE_MIN_INTERVAL_MS,
  WS_MAX_FRAME_BYTES,
  reconnectDelay,
  type ClientMessage,
  type PresenceState,
  type ServerMessage,
} from "@cm/shared";
import type { ConnStatus } from "./protocol";

export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  rand(): number;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  rand: () => Math.random(),
};

/** Sends at most one presence frame per interval; the latest requested state wins (trailing edge). */
export class PresenceCoalescer {
  private lastSentAt = -Infinity;
  private lastSent: PresenceState | null = null;
  private pending: PresenceState | null = null;
  private timer: unknown = null;

  constructor(
    private readonly send: (s: PresenceState) => void,
    private readonly clock: Clock,
    private readonly intervalMs = PRESENCE_MIN_INTERVAL_MS,
  ) {}

  set(state: PresenceState): void {
    if (state === this.lastSent && this.pending === null) return;
    const wait = this.lastSentAt + this.intervalMs - this.clock.now();
    if (wait <= 0) {
      this.flush(state);
      return;
    }
    this.pending = state;
    if (this.timer === null) {
      this.timer = this.clock.setTimeout(() => {
        this.timer = null;
        const p = this.pending;
        this.pending = null;
        if (p !== null && p !== this.lastSent) this.flush(p);
      }, wait);
    }
  }

  /** After a reconnect the room has forgotten our state: forget what we sent (does not bypass the interval). */
  reset(): void {
    const want = this.pending ?? this.lastSent;
    this.lastSent = null;
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
    if (want !== null) this.set(want);
  }

  dispose(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
  }

  private flush(s: PresenceState): void {
    this.lastSent = s;
    this.lastSentAt = this.clock.now();
    this.pending = null;
    this.send(s);
  }
}

export interface ConnectionOptions {
  /** Upgrade URL without a ticket (e.g. wss://gw/v1/rooms/<room>/ws?kind=extension). */
  url: string;
  token: string;
  /** Single-use ticket for one upgrade; null = failed (back off and retry). Omit only in tests. */
  getTicket?: () => Promise<string | null>;
  lastDigestVersion: () => number;
  createSocket: (url: string) => SocketLike;
  clock: Clock;
  onMessage: (m: ServerMessage) => void;
  onStatus: (s: ConnStatus) => void;
  /** Called each time a socket opens and hello was sent (resume point for digest refetch). */
  onOpen?: () => void;
}

export function parseServerMessage(data: unknown): ServerMessage | null {
  if (typeof data !== "string" || data.length > WS_MAX_FRAME_BYTES) return null;
  let m: unknown;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof m !== "object" || m === null) return null;
  const o = m as Record<string, unknown>;
  switch (o.type) {
    case "digest_changed":
      return typeof o.digest_version === "number" && Number.isInteger(o.digest_version) && o.digest_version >= 0
        ? { type: "digest_changed", digest_version: o.digest_version }
        : null;
    case "presence_summary":
      return isCount(o.people) && isCount(o.agents)
        ? { type: "presence_summary", people: o.people, agents: o.agents }
        : null;
    case "claim_state":
      return typeof o.claim_id === "string" &&
        (o.state === "contested" || o.state === "stale_reverify" || o.state === "retired")
        ? { type: "claim_state", claim_id: o.claim_id, state: o.state }
        : null;
    case "pong":
      return { type: "pong" };
    case "error":
      return o.code === "unauthorized" ||
        o.code === "bad_frame" ||
        o.code === "too_large" ||
        o.code === "rate_limited" ||
        o.code === "hello_required"
        ? { type: "error", code: o.code }
        : null;
    default:
      return null;
  }
}
function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e9;
}

export class RoomConnection {
  status: ConnStatus = "idle";
  private ws: SocketLike | null = null;
  private attempt = 0;
  private retryTimer: unknown = null;
  private stopped = true;
  private readonly presence: PresenceCoalescer;
  private gen = 0;

  constructor(private readonly o: ConnectionOptions) {
    this.presence = new PresenceCoalescer((state) => this.sendMsg({ type: "presence", state }), o.clock);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.gen++;
    if (this.retryTimer !== null) this.o.clock.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.presence.dispose();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
    this.setStatus("idle");
  }

  setPresence(state: PresenceState): void {
    this.presence.set(state);
  }

  private setStatus(s: ConnStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.o.onStatus(s);
  }

  private sendMsg(m: ClientMessage): void {
    if (this.ws && this.status === "open") this.ws.send(JSON.stringify(m));
  }

  private connect(): void {
    this.setStatus("connecting");
    const gen = ++this.gen;
    if (!this.o.getTicket) {
      this.openSocket(this.o.url);
      return;
    }
    this.o.getTicket().then(
      (t) => {
        if (gen !== this.gen || this.stopped) return;
        if (!t) this.scheduleRetry();
        else this.openSocket(this.o.url + (this.o.url.includes("?") ? "&" : "?") + "ticket=" + encodeURIComponent(t));
      },
      () => {
        if (gen === this.gen && !this.stopped) this.scheduleRetry();
      },
    );
  }

  private openSocket(url: string): void {
    const ws = this.o.createSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.status = "open";
      this.o.onStatus("open");
      ws.send(
        JSON.stringify({
          type: "hello",
          token: this.o.token,
          client: "extension",
          last_digest_version: this.o.lastDigestVersion(),
        } satisfies ClientMessage),
      );
      this.presence.reset();
      this.o.onOpen?.();
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      const m = parseServerMessage(ev.data);
      if (!m) return;
      if (m.type === "error" && m.code === "unauthorized") {
        // Retrying with the same token cannot succeed; wait for the user to fix config.
        this.stop();
        this.setStatus("unauthorized");
        return;
      }
      this.attempt = 0; // server is talking to us: connection is healthy
      this.o.onMessage(m);
    };
    const lost = () => {
      if (this.ws !== ws || this.stopped) return;
      this.ws = null;
      this.scheduleRetry();
    };
    ws.onclose = lost;
    ws.onerror = lost;
  }

  private scheduleRetry(): void {
    const delay = reconnectDelay(this.attempt, () => this.o.clock.rand());
    this.attempt += 1;
    this.setStatus("backoff");
    this.retryTimer = this.o.clock.setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) this.connect();
    }, delay);
  }
}
