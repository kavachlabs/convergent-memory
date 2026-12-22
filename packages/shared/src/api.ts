/**
 * Gateway HTTP bodies (section 5) and MCP tool input/output types.
 * All calls carry `Authorization: Bearer <agent token>`.
 */

import type { UNTRUSTED_LABEL } from "./constants";
import type { Claim, DigestEntry, Evidence, FixByKind, FixKind, ReceiptInput, RoomStatus } from "./claim";
import type { InclusionProof, TreeHead } from "./events";
import type { ClientKind } from "./messages";
import type { ValidationErrorCode } from "./result";

export const AUTH_HEADER = "authorization";
export const BEARER_PREFIX = "Bearer ";

/**
 * Route templates. `:roomId` is ONE path segment: the canonical room id percent-encoded with
 * encodeURIComponent (it contains ":" and "/"). The gateway decodes it.
 */
export const ROUTES = {
  digest: "/v1/rooms/:roomId/digest", // GET ?v={digestVersion}; ETag "<digest_version>", 304 on If-None-Match
  roomProofs: "/v1/rooms/:roomId/proofs", // GET batch inclusion proofs for all active claims in the room's digest
  stage: "/v1/rooms/:roomId/stage", // POST
  receipts: "/v1/rooms/:roomId/receipts", // POST
  status: "/v1/rooms/:roomId/status", // GET counts only (RoomStatus)
  roomMetrics: "/v1/rooms/:roomId/metrics", // GET counts only (RoomMetrics), for the dashboard
  wsTicket: "/v1/rooms/:roomId/ws-ticket", // POST (bearer) -> WsTicketResponse
  ws: "/v1/rooms/:roomId/ws", // GET upgrade, ?ticket=<single-use ticket> (or bearer header); the kind comes from the token's harness (clientKindFor), ?kind=dashboard may only lower it
  logEntry: "/v1/log/:index", // GET
  logProof: "/v1/log/proof", // GET ?claim={id}
  logHead: "/v1/log/head", // GET current signed tree head (503 without LOG_SIGNING_KEY)
  logConsistency: "/v1/log/consistency", // GET ?from={size}&to={size} RFC 6962 consistency proof
  verify: "/v1/principals/verify", // POST VerifyStartRequestBody -> VerificationChallenge
  verifyComplete: "/v1/principals/verify/complete", // POST VerifyCompleteRequestBody -> {verified, pubkey}
  revoke: "/v1/principals/revoke", // POST OrgRevocationRequestBody (org-signed) -> {revoked: true}
  metrics: "/v1/metrics", // GET gateway counters (MetricsSnapshot)
  healthz: "/v1/healthz", // GET
  mcp: "/mcp",
} as const;

/** Fill a ROUTES template with a room id (percent-encoded as one segment). */
export function roomRoute(template: string, roomId: string): string {
  return template.replace(":roomId", encodeURIComponent(roomId));
}

/** Path for GET /v1/rooms/{roomId}/proofs (R2 room-level batch proofs). */
export function roomProofsPath(roomId: string): string {
  return roomRoute(ROUTES.roomProofs, roomId);
}

/** GET /v1/rooms/{roomId}/proofs response. */
export interface RoomProofsResponse {
  digest_version: number;
  head: TreeHead;
  proofs: Record<string, InclusionProof>;
}

/**
 * Gateway -> Room DO attestation headers on the forwarded WebSocket upgrade. The gateway strips EVERY
 * client-supplied header starting with INTERNAL_HEADER_PREFIX before forwarding, then sets these. The Room DO
 * is reachable only through the ROOM binding (gateway code), so it trusts them.
 */
export const INTERNAL_HEADER_PREFIX = "x-cm-";
export const INTERNAL_HEADERS = {
  /** Org verified by the gateway (bearer path). */
  verifiedOrg: "x-cm-verified-org",
  verifiedHarness: "x-cm-verified-harness",
  verifiedVendor: "x-cm-verified-vendor",
  verifiedAgentKey: "x-cm-verified-agent-key",
  /** iat / exp (ms) of the verified agent token: the room closes the socket once the token expires or is revoked. */
  verifiedIat: "x-cm-verified-iat",
  verifiedExp: "x-cm-verified-exp",
  /** Single-use WS ticket (ticket path); the room consumes it and learns the org from it. */
  wsTicket: "x-cm-ws-ticket",
  /** ClientKind of the connection, derived by the gateway from the verified token (clientKindFor); ticket path: only "dashboard" (a downgrade), the room derives the rest from the ticket. */
  client: "x-cm-client",
  /** Canonical room id (fallback when ctx.id.name is unavailable; verified against ctx.id). */
  room: "x-cm-room",
} as const;

/** WS ticket: base64url of 32 random bytes. */
export const WS_TICKET_RE = /^[A-Za-z0-9_-]{43}$/;

/** POST /v1/rooms/{roomId}/ws-ticket body (optional). */
export interface WsTicketRequestBody {
  client?: ClientKind;
}
/** 200 body: a single-use ticket valid for WS_TICKET_TTL_MS, bound to this room and the caller's org. */
export interface WsTicketResponse {
  ticket: string;
  expires_at: number;
}

/** POST /v1/rooms/{roomId}/stage body. roomId in the path must equal claim.room. */
export interface StageRequestBody {
  claim: Claim;
  /** Agent signature over canonicalClaimJson(claim). */
  sig: string;
}
/** 202 body. Identical for every well-formed claim, so staging cannot be probed. */
export interface StageResponse {
  status: "accepted";
}

/** POST /v1/rooms/{roomId}/receipts body. */
export interface ReceiptsRequestBody {
  receipts: { receipt: ReceiptInput; sig: string }[];
}
export interface ReceiptsResponse {
  status: "ok";
}

/** POST /v1/principals/verify body. */
export type VerifyRequestBody = { method: "dns_txt"; domain: string } | { method: "github_org"; org: string };
/** POST /v1/principals/verify (start) body: the target plus the org's own Ed25519 public key (org-held keys). */
export type VerifyStartRequestBody = VerifyRequestBody & { pubkey: string };
/** verify/complete names the key being verified (N2: challenges are stateless, recomputed from org + pubkey + epoch). */
export type VerifyCompleteRequestBody = VerifyRequestBody & { pubkey: string };

export type ApiErrorCode =
  | ValidationErrorCode
  | "unauthorized"
  | "forbidden"
  | "quota_exceeded"
  | "not_found"
  | "not_allowlisted"
  | "payload_too_large"
  | "unavailable"
  | "internal";
export interface ApiErrorBody {
  error: ApiErrorCode;
  /** Dotted field path for validation errors. */
  path?: string;
}

// ---------------------------------------------------------------------------------------------
// MCP tools (served from the gateway with createMcpHandler)
// ---------------------------------------------------------------------------------------------

export const MCP_TOOLS = {
  lookup: "rooms.lookup",
  reportFix: "rooms.report_fix",
  reportOutcome: "rooms.report_outcome",
  status: "rooms.status",
} as const;
export type McpToolName = (typeof MCP_TOOLS)[keyof typeof MCP_TOOLS];

/**
 * Which room a tool call is about: exactly one of
 *  url     — page URL (client-core strips query/fragment/session ids and keys it to a web room)
 *  package — "<registry>/<name>", e.g. "npm/@acme/sdk"
 *  cli     — tool name, e.g. "supabase"
 */
export type RoomTarget = { url: string } | { package: string } | { cli: string };

export type LookupInput = RoomTarget & {
  /** Version the agent is using (exact or partial, e.g. "5.1.0" / "20.19"). */
  version?: string;
  /** Error as text; normalised + redacted (client-core) before it is hashed into error_sig. */
  error?: string;
  /** Precomputed error_sig (64 hex), alternative to `error`. */
  error_sig?: string;
  /** Section hash of the page section the agent is reading. */
  section_hash?: string;
};
export interface LookupOutput {
  room: string;
  digest_version: number;
  matches: DigestEntry[];
  /** Matches rendered through the fixed template (client-core), labelled untrusted. */
  rendered: string;
  label: typeof UNTRUSTED_LABEL;
}

export type ReportFixInput = RoomTarget & {
  section_hash: string;
  version_range: string;
  /** Error as text (normalised + redacted before hashing) or a precomputed normalised form. */
  error: string;
  evidence: Evidence;
  source_ref?: string;
} & { [K in FixKind]: { kind: K; fix: FixByKind[K] } }[FixKind];
export interface ReportFixOutput {
  status: "accepted";
}

export interface ReportOutcomeInput {
  claim_id: string;
  resolved: boolean;
  /** Exact version used; defaults to the version from the matching lookup. */
  version?: string;
}
export interface ReportOutcomeOutput {
  status: "ok";
}

export type StatusInput = RoomTarget;
export type StatusOutput = RoomStatus;

/**
 * GET /v1/rooms/{roomId}/metrics: counts only, built from promoted state, receipts and presence. Nothing here
 * is derived from staging (spec section 6, rule 1), so it is safe to serve publicly.
 */
export interface RoomMetrics {
  room: string;
  digest_version: number;
  claims: { active: number; contested: number; stale_reverify: number; retired: number };
  /** Aggregated receipts on promoted claims (staged claims never have receipts). */
  receipts: { resolved: number; failed: number };
  presence: { people: number; agents: number };
  agents_seen_week: number;
  /** Promoted claims, newest first (at most 20): ids and states are public in the transparency log anyway. */
  recent: { claim_id: string; kind: FixKind; state: "active" | "contested" | "stale_reverify" | "retired"; log_index: number | null; promoted_at: number }[];
  /**
   * The "exposed" invariant, checked by the Room DO every time it builds a digest: of the entries it was
   * about to serve, how many had a claim_id that is not an active row of the promoted table. Such entries
   * are withheld (fail closed) and counted. Should be 0 by construction. `digests_built`/`entries_checked`
   * count since the object last started; `exposed` is persisted.
   */
  exposure: { digests_built: number; entries_checked: number; exposed: number };
}
