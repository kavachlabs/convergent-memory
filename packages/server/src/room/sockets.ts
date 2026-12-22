/**
 * WebSocket helpers for the Room DO (Hibernation API). Presence lives only in each socket's
 * serializeAttachment data (section 4), never in SQLite.
 *
 * Gateway -> room contract for GET /v1/rooms/{roomId}/ws: the gateway strips every client-supplied
 * `x-cm-*` header, authenticates, and forwards the upgrade to the room's fetch() with the header names in
 * INTERNAL_HEADERS (@cm/shared). Exactly one of:
 *   - bearer path:  x-cm-verified-org / -harness / -vendor / -agent-key (gateway verified the agent token);
 *   - ticket path:  x-cm-ws-ticket (single-use ticket the room itself issued via issueWsTicket; the room
 *                   consumes it atomically and learns the org from its own table).
 * Plus x-cm-room (canonical roomId, only needed if ctx.id.name is missing), x-cm-verified-iat / -exp (bearer path:
 * the token's times; the ticket stores its own), and optionally x-cm-client. The connection kind is derived from the
 * authenticated harness (clientKindFor); x-cm-client can only lower it to "dashboard" (L8).
 * The room refuses an upgrade carrying neither. The hello frame's token must name the same org.
 */

import {
  CLIENT_KINDS,
  ED25519_PUBKEY_RE,
  HARNESS_RE,
  INTERNAL_HEADERS,
  ORG_ID_RE,
  VENDOR_RE,
  type ClientKind,
  type SocketAttachment,
  type VerifiedAgent,
} from "@cm/shared";

/** Token bucket per socket: burst RATE_BURST frames, refilled at RATE_REFILL_PER_SEC. */
export const RATE_BURST = 10;
export const RATE_REFILL_PER_SEC = 1;
/** Rate-limit violations before the room closes the socket. */
export const MAX_STRIKES = 3;

/** Most open sockets one org may hold in one room (L8: presence inflation). */
export const MAX_SOCKETS_PER_ORG = 32;

/** Close codes. */
export const CLOSE_POLICY = 1008;
export const CLOSE_TOO_BIG = 1009;

export interface RoomSocketAttachment extends SocketAttachment {
  /** True once hello was accepted. */
  hello: boolean;
  /** Org asserted by the gateway (bearer) or bound to the consumed ticket. Never null for an accepted upgrade. */
  gateway_org: string | null;
  agent_key: string | null;
  /** iat / exp (ms) of the authenticated token. The room closes the socket after exp or once agentStatus is invalid. */
  token_iat: number;
  token_exp: number;
  tokens: number;
  tokens_at: number;
  strikes: number;
}

export function parseClientKind(v: string | null): ClientKind | null {
  return v !== null && (CLIENT_KINDS as readonly string[]).includes(v) ? (v as ClientKind) : null;
}

const MS_RE = /^\d{1,15}$/;

/** The gateway-verified identity from the bearer-path headers, or null if any is missing/malformed. */
export function verifiedAgentFromHeaders(
  h: Headers,
): { agent: VerifiedAgent; agent_key: string; iat: number; exp: number } | null {
  const org = h.get(INTERNAL_HEADERS.verifiedOrg);
  const harness = h.get(INTERNAL_HEADERS.verifiedHarness);
  const vendor = h.get(INTERNAL_HEADERS.verifiedVendor);
  const key = h.get(INTERNAL_HEADERS.verifiedAgentKey);
  if (!org || !ORG_ID_RE.test(org) || !harness || !HARNESS_RE.test(harness) || !vendor || !VENDOR_RE.test(vendor)) return null;
  if (!key || !ED25519_PUBKEY_RE.test(key)) return null;
  const iat = h.get(INTERNAL_HEADERS.verifiedIat);
  const exp = h.get(INTERNAL_HEADERS.verifiedExp);
  if (!iat || !MS_RE.test(iat) || !exp || !MS_RE.test(exp)) return null;
  return { agent: { org, harness, vendor }, agent_key: key, iat: Number(iat), exp: Number(exp) };
}

export function newAttachment(
  client: ClientKind | null,
  gatewayOrg: string | null,
  now: number,
  token: { iat: number; exp: number } = { iat: 0, exp: now },
): RoomSocketAttachment {
  return {
    client: client ?? "dashboard",
    org: null,
    presence: "idle",
    connected_at: now,
    last_presence_at: 0,
    hello: false,
    gateway_org: gatewayOrg,
    agent_key: null,
    token_iat: token.iat,
    token_exp: token.exp,
    tokens: RATE_BURST,
    tokens_at: now,
    strikes: 0,
  };
}

/** Consume one token; returns false when the bucket is empty. Mutates `a`. */
export function takeToken(a: RoomSocketAttachment, now: number): boolean {
  const refill = ((now - a.tokens_at) / 1000) * RATE_REFILL_PER_SEC;
  a.tokens = Math.min(RATE_BURST, a.tokens + Math.max(0, refill));
  a.tokens_at = now;
  if (a.tokens < 1) return false;
  a.tokens -= 1;
  return true;
}

/** people = extension connections, agents = mcp connections (after hello); dashboards are not counted. */
export function presenceCounts(atts: Iterable<RoomSocketAttachment | null>): { people: number; agents: number } {
  let people = 0;
  let agents = 0;
  for (const a of atts) {
    if (!a || !a.hello) continue;
    if (a.client === "extension") people++;
    else if (a.client === "mcp") agents++;
  }
  return { people, agents };
}
