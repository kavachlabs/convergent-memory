/**
 * Room WebSocket frames (section 5): JSON, one `type` field, max WS_MAX_FRAME_BYTES.
 * `ping`/`pong` are exact strings (WS_PING_FRAME / WS_PONG_FRAME) answered by the Hibernation API
 * auto-response, so they never wake the room.
 */

import type { ClaimStateChange } from "./claim";

export type ClientKind = "extension" | "mcp" | "dashboard";
export const CLIENT_KINDS: readonly ClientKind[] = ["extension", "mcp", "dashboard"];

/**
 * Agent-token harness names that make a connection an "extension" (counted as a person in presence). Mint the browser
 * extension's token with `cm-org mint --harness extension` (or `extension-<variant>`). Harness "dashboard" makes a
 * dashboard connection; any other harness is an agent ("mcp").
 */
export const EXTENSION_HARNESS = "extension";
export const DASHBOARD_HARNESS = "dashboard";

/**
 * The connection kind, derived server-side from the AUTHENTICATED agent token's harness (never from what the client
 * claims, review L8). `requested` (the client's `?kind=` / hello value) can only lower it to "dashboard" (not counted
 * in presence); it can never raise it. No authenticated harness (null) gives the least-privileged kind, "dashboard".
 */
export function clientKindFor(harness: string | null | undefined, requested?: string | null): ClientKind {
  if (typeof harness !== "string" || harness === "" || requested === "dashboard") return "dashboard";
  if (harness === EXTENSION_HARNESS || harness.startsWith(EXTENSION_HARNESS + "-")) return "extension";
  if (harness === DASHBOARD_HARNESS) return "dashboard";
  return "mcp";
}
export type PresenceState = "reading" | "working" | "idle";
export const PRESENCE_STATES: readonly PresenceState[] = ["reading", "working", "idle"];

// client -> room
export interface HelloMsg {
  type: "hello";
  token: string;
  client: ClientKind;
  /** Last digest version the client has seen (0 if none); room answers with digest_changed if newer. */
  last_digest_version: number;
}
export interface PresenceMsg {
  type: "presence";
  state: PresenceState;
}
export interface PingMsg {
  type: "ping";
}
export type ClientMessage = HelloMsg | PresenceMsg | PingMsg;

// room -> client
export interface DigestChangedMsg {
  type: "digest_changed";
  digest_version: number;
}
/** people = extension connections, agents = mcp connections; dashboards are not counted. */
export interface PresenceSummaryMsg {
  type: "presence_summary";
  people: number;
  agents: number;
}
export interface ClaimStateMsg {
  type: "claim_state";
  claim_id: string;
  state: ClaimStateChange;
}
export interface PongMsg {
  type: "pong";
}
export type WsErrorCode = "bad_frame" | "too_large" | "unauthorized" | "rate_limited" | "hello_required";
export const WS_ERROR_CODES: readonly WsErrorCode[] = [
  "bad_frame",
  "too_large",
  "unauthorized",
  "rate_limited",
  "hello_required",
];
/** [ext] Sent before the room closes a socket or drops a frame. */
export interface ErrorMsg {
  type: "error";
  code: WsErrorCode;
}
export type ServerMessage = DigestChangedMsg | PresenceSummaryMsg | ClaimStateMsg | PongMsg | ErrorMsg;

/** Per-connection data stored with serializeAttachment (survives hibernation). */
export interface SocketAttachment {
  client: ClientKind;
  /** Verified org (null until hello is verified). */
  org: string | null;
  presence: PresenceState;
  connected_at: number;
  last_presence_at: number;
}
