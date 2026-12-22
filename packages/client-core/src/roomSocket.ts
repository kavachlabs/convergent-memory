/**
 * Room WebSocket client with jittered reconnect (reconnectDelay) and resume from the last digest version.
 * The WebSocket constructor is injectable (browser WebSocket, Node 22 global WebSocket, `ws`, tests).
 * The long-lived agent token never travels in the URL. The upgrade is authenticated with a single-use,
 * short-lived ticket (POST /v1/rooms/{roomId}/ws-ticket with the bearer token, see GatewayClient.wsTicket):
 * pass `getTicket` and a fresh ticket is fetched before EVERY (re)connect. The token itself is sent in the
 * first frame (`hello`), which the room binds to the ticket's org and agent key.
 */

import {
  encodeMessage,
  parseServerMessage,
  PRESENCE_MIN_INTERVAL_MS,
  reconnectDelay,
  ROUTES,
  WS_PING_FRAME,
  type ClaimStateMsg,
  type ClientKind,
  type PresenceState,
  type PresenceSummaryMsg,
  type ServerMessage,
} from "@cm/shared";
import { roomPath, type TimerApi } from "./gatewayClient";

/** Minimal WebSocket surface (property-style handlers, supported by browsers, Node and `ws`). */
export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type WebSocketFactory = (url: string) => WebSocketLike;

export type SocketStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export interface RoomSocketOptions {
  baseUrl: string;
  roomId: string;
  client: ClientKind;
  getToken: () => string | Promise<string>;
  /**
   * Fetch a single-use WS ticket for this room (null on failure: the socket backs off and retries).
   * Required by the public gateway; omit only for test servers that authenticate otherwise.
   */
  getTicket?: () => Promise<string | null>;
  /** Digest version already held (0 if none). */
  lastDigestVersion?: number;
  wsFactory?: WebSocketFactory;
  timers?: TimerApi;
  rand?: () => number;
  now?: () => number;
  /** Ping interval; 0 disables. Default 25 s. */
  pingIntervalMs?: number;
  onDigestChanged?: (digestVersion: number) => void;
  onClaimState?: (m: ClaimStateMsg) => void;
  onPresenceSummary?: (m: PresenceSummaryMsg) => void;
  onStatus?: (s: SocketStatus) => void;
  onServerError?: (code: string) => void;
}

export interface RoomSocket {
  connect(): void;
  close(): void;
  /** Tell the socket a newer digest was fetched over HTTP so a reconnect resumes from it. */
  markDigestVersion(v: number): void;
  /** Rate-limited to one frame per PRESENCE_MIN_INTERVAL_MS; returns whether a frame was sent. */
  setPresence(state: PresenceState): boolean;
  readonly status: SocketStatus;
  readonly lastDigestVersion: number;
}

export function toWsUrl(baseUrl: string, roomId: string): string {
  const b = baseUrl.replace(/\/+$/, "").replace(/^http(s?):/i, (_m, s: string) => `ws${s}:`);
  return b + roomPath(ROUTES.ws, roomId);
}

/** Full upgrade URL: client kind and (optional) ticket as query parameters. Never a token. */
export function wsConnectUrl(baseUrl: string, roomId: string, client: ClientKind, ticket?: string | null): string {
  const q = new URLSearchParams({ kind: client });
  if (ticket) q.set("ticket", ticket);
  return `${toWsUrl(baseUrl, roomId)}?${q.toString()}`;
}

const OPEN = 1;

export function createRoomSocket(o: RoomSocketOptions): RoomSocket {
  const factory: WebSocketFactory =
    o.wsFactory ?? ((url) => new (globalThis as unknown as { WebSocket: new (u: string) => WebSocketLike }).WebSocket(url));
  const timers: TimerApi = o.timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const rand = o.rand ?? Math.random;
  const now = o.now ?? Date.now;
  const pingEvery = o.pingIntervalMs ?? 25_000;

  let ws: WebSocketLike | null = null;
  let status: SocketStatus = "idle";
  let attempt = 0;
  let last = o.lastDigestVersion ?? 0;
  let reconnectTimer: unknown = null;
  let pingTimer: unknown = null;
  let stopped = false;
  let lastPresenceAt = -Infinity;
  let generation = 0;

  const setStatus = (s: SocketStatus): void => {
    if (status === s) return;
    status = s;
    o.onStatus?.(s);
  };

  const stopPing = (): void => {
    if (pingTimer !== null) timers.clearTimeout(pingTimer);
    pingTimer = null;
  };
  const schedulePing = (gen: number): void => {
    if (pingEvery <= 0) return;
    pingTimer = timers.setTimeout(() => {
      if (gen !== generation || !ws || ws.readyState !== OPEN) return;
      try {
        ws.send(WS_PING_FRAME);
      } catch {
        /* close handler reconnects */
      }
      schedulePing(gen);
    }, pingEvery);
  };

  const scheduleReconnect = (): void => {
    if (stopped) return;
    setStatus("reconnecting");
    const delay = reconnectDelay(attempt, rand);
    attempt++;
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      open();
    }, delay);
  };

  function handle(msg: ServerMessage): void {
    switch (msg.type) {
      case "digest_changed":
        if (msg.digest_version > last) {
          last = msg.digest_version;
          o.onDigestChanged?.(msg.digest_version);
        }
        break;
      case "claim_state":
        o.onClaimState?.(msg);
        break;
      case "presence_summary":
        o.onPresenceSummary?.(msg);
        break;
      case "error":
        o.onServerError?.(msg.code);
        break;
      case "pong":
        break;
    }
  }

  function open(): void {
    if (stopped) return;
    const gen = ++generation;
    setStatus(attempt === 0 ? "connecting" : "reconnecting");
    if (!o.getTicket) {
      openWith(gen, null);
      return;
    }
    void o.getTicket().then(
      (t) => {
        if (gen !== generation || stopped) return;
        if (!t) scheduleReconnect();
        else openWith(gen, t);
      },
      () => {
        if (gen === generation && !stopped) scheduleReconnect();
      },
    );
  }

  function openWith(gen: number, ticket: string | null): void {
    let sock: WebSocketLike;
    try {
      sock = factory(wsConnectUrl(o.baseUrl, o.roomId, o.client, ticket));
    } catch {
      scheduleReconnect();
      return;
    }
    ws = sock;
    sock.onopen = () => {
      if (gen !== generation || stopped) return;
      void (async () => {
        try {
          const token = await o.getToken();
          if (gen !== generation || stopped) return;
          sock.send(encodeMessage({ type: "hello", token, client: o.client, last_digest_version: last }));
          setStatus("open");
          stopPing();
          schedulePing(gen);
        } catch {
          sock.close();
        }
      })();
    };
    sock.onmessage = (ev) => {
      if (gen !== generation) return;
      const data = ev.data;
      if (typeof data !== "string" && !(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)) return;
      const parsed = parseServerMessage(data);
      if (parsed.ok) {
        attempt = 0; // connection proven healthy
        handle(parsed.value);
      }
    };
    sock.onerror = () => {
      /* followed by onclose */
    };
    sock.onclose = () => {
      if (gen !== generation) return;
      stopPing();
      ws = null;
      scheduleReconnect();
    };
  }

  return {
    connect() {
      if (ws || reconnectTimer !== null || (status === "connecting" && !stopped)) return;
      stopped = false;
      open();
    },
    close() {
      stopped = true;
      generation++;
      stopPing();
      if (reconnectTimer !== null) timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
      const s = ws;
      ws = null;
      if (s) {
        s.onopen = s.onmessage = s.onclose = s.onerror = null;
        try {
          s.close(1000);
        } catch {
          /* already closed */
        }
      }
      setStatus("closed");
    },
    markDigestVersion(v) {
      if (v > last) last = v;
    },
    setPresence(state) {
      const t = now();
      if (!ws || ws.readyState !== OPEN || status !== "open" || t - lastPresenceAt < PRESENCE_MIN_INTERVAL_MS) return false;
      lastPresenceAt = t;
      ws.send(encodeMessage({ type: "presence", state }));
      return true;
    },
    get status() {
      return status;
    },
    get lastDigestVersion() {
      return last;
    },
  };
}
