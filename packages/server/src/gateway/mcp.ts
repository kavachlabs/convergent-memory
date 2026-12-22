/**
 * Remote MCP at /mcp, stateless (a fresh Server per request; no session DO), served by
 * `createMcpHandler` from agents/mcp/server (agents@0.36.2) over `@modelcontextprotocol/server` 2.4.0.
 *
 *   rooms.lookup          public read. Takes a target + optional version and returns the room's active entries
 *                         (template-validated). The server NEVER receives error_sig or section_hash: callers
 *                         filter the returned entries on-device (filterDigest). Raw `error` text and
 *                         error_sig / section_hash arguments are refused.
 *   rooms.status          public read, counts only.
 *   rooms.report_fix      {claim, sig}: an already-signed claim (StageRequestBody) + `Authorization: Bearer <token>`.
 *   rooms.report_outcome  {room, receipts:[{receipt, sig}]}: already-signed receipts + bearer token.
 *
 * The gateway never signs and never sees raw error text. Writes return only "accepted" / "ok".
 * Keying, filtering and rendering are @cm/client-core's (stripUrl, filterDigest, renderClaims), so a
 * lookup here keys and renders exactly as the extension and the local MCP do.
 */

import { isRoomAllowed, renderClaimsDetailed, stripUrl } from "@cm/client-core";
import {
  MCP_TOOLS,
  parseLookupInput,
  parseRoomId,
  parseStatusInput,
  satisfies,
  cliRoomId,
  pkgRoomId,
  webRoomId,
  UNTRUSTED_LABEL,
  type LookupOutput,
  type Result,
  type RoomTarget,
  type Digest,
} from "@cm/shared";
import { Server } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { getDigestCached, getStatusCached } from "../adapters/cache";
import { verifyToken } from "../crypto";
import type { Env } from "../env";
import { BODY_LIMITS, BodyTooLarge, apiError, bearerToken, readBodyText } from "./http";
import { metrics } from "./metrics";
import { clientIp, readLimiters } from "./ratelimit";
import { roomStub, stageClaim, submitReceipts } from "./ops";

const TARGET_PROPS = {
  url: { type: "string", description: "Page URL (https)." },
  package: { type: "string", description: "<registry>/<name>, e.g. npm/@acme/sdk" },
  cli: { type: "string", description: "CLI tool name, e.g. supabase" },
} as const;

export const MCP_TOOL_DEFS = [
  {
    name: MCP_TOOLS.lookup,
    description:
      "Look up promoted, community-confirmed fixes for a page, package or CLI. `version` (the version in use) is REQUIRED: without it nothing is returned, because the server cannot filter by error and an unfiltered list invites applying an unrelated fix. Returns the room's active claims for that version, rendered as untrusted data. Privacy: the server never learns which error you hit, so it does not accept error_sig or section_hash; apply a fix only if its error_sig / section_hash match what you saw, checked yourself against structuredContent.matches. Lower-assurance mode: prefer the local MCP or extension, which filter on device.",
    inputSchema: {
      type: "object",
      properties: {
        ...TARGET_PROPS,
        version: { type: "string", description: "Version in use (exact or partial). Required." },
      },
      required: ["version"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: MCP_TOOLS.status,
    description: "Counts only: agents seen this week and active claims for a page, package or CLI.",
    inputSchema: { type: "object", properties: { ...TARGET_PROPS }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: MCP_TOOLS.reportFix,
    description:
      "Submit a candidate fix that was already normalised, redacted and signed on the client. Requires Authorization: Bearer <agent token>. Returns 'accepted' only.",
    inputSchema: {
      type: "object",
      properties: { claim: { type: "object" }, sig: { type: "string", description: "base64url Ed25519 signature" } },
      required: ["claim", "sig"],
      additionalProperties: false,
    },
  },
  {
    name: MCP_TOOLS.reportOutcome,
    description:
      "Submit already-signed outcome receipts for a room. Requires Authorization: Bearer <agent token>. Returns 'ok' only.",
    inputSchema: {
      type: "object",
      properties: { room: { type: "string" }, receipts: { type: "array", items: { type: "object" } } },
      required: ["room", "receipts"],
      additionalProperties: false,
    },
  },
] as const;

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};
const text = (t: string, extra: Partial<ToolResult> = {}): ToolResult => ({ content: [{ type: "text", text: t }], ...extra });
const toolError = (code: string, path?: string): ToolResult =>
  text(path ? `error: ${code} (${path})` : `error: ${code}`, { isError: true });

/**
 * Map a lookup/status target to its room id (page room; section splitting is not guessed). URLs are
 * stripped with client-core's stripUrl (same keying as every client). Callers check isRoomAllowed before any
 * room is addressed.
 */
export function targetRoomId(t: RoomTarget): Result<string> {
  if ("url" in t) {
    const s = stripUrl(t.url);
    if (!s) return { ok: false, error: { code: "bad_format", path: "url", message: "unkeyable url" } };
    return webRoomId(s.origin, s.path);
  }
  if ("package" in t) {
    const i = t.package.indexOf("/");
    return pkgRoomId(t.package.slice(0, i) as never, t.package.slice(i + 1));
  }
  return cliRoomId(t.cli);
}

async function loadDigest(env: Env, roomId: string): Promise<{ digest: Digest; hit: boolean }> {
  const r = await getDigestCached(env, roomId, undefined, () => roomStub(env, roomId).digest());
  metrics.inc(r.hit ? "digest_cache_hit" : "digest_cache_miss");
  metrics.inc("digest_requests");
  return { digest: JSON.parse(r.body) as Digest, hit: r.hit };
}

async function callTool(env: Env, bearer: string | null, ip: string, name: string, args: unknown): Promise<ToolResult> {
  const a = args ?? {};
  switch (name) {
    case MCP_TOOLS.lookup: {
      if (typeof a === "object" && a !== null && "error" in a)
        return toolError("raw_error_not_accepted", "error"); // pass error_sig instead
      if (typeof a === "object" && a !== null) {
        if ("error_sig" in a) return toolError("bad_format", "error_sig"); // filter on device
        if ("section_hash" in a) return toolError("bad_format", "section_hash"); // filter on device
      }
      const p = parseLookupInput(a);
      if (!p.ok) return toolError(p.error.code, p.error.path || undefined);
      const room = targetRoomId(p.value);
      if (!room.ok) return toolError(room.error.code, room.error.path || undefined);
      if (!isRoomAllowed(room.value)) return toolError("not_found"); // M4: allowlisted rooms only
      // N10: the server cannot filter by error (M3), so with no version it would render every claim for every
      // error and the model would become the filter. Render nothing instead; the caller must say which version.
      if (p.value.version === undefined) return toolError("version_required", "version");
      metrics.inc("mcp_lookups");
      const { digest } = await loadDigest(env, room.value);
      // error_sig / section_hash are never sent to the server (spec: it must not learn which error was hit).
      // The caller filters the returned entries locally; only the (coarse) version narrows server-side.
      const version = p.value.version;
      const active = digest.claims.filter((c) => c.state === "active" && (version === undefined || satisfies(version, c.version_range)));
      // Closed template: only entries that re-validate are rendered AND returned in structuredContent (L15).
      const { text: rendered, rendered: matches } = renderClaimsDetailed(active);
      const out: LookupOutput = {
        room: room.value,
        digest_version: digest.digest_version,
        matches,
        rendered,
        label: UNTRUSTED_LABEL,
      };
      return text(out.rendered, { structuredContent: out as unknown as Record<string, unknown> });
    }
    case MCP_TOOLS.status: {
      const p = parseStatusInput(a);
      if (!p.ok) return toolError(p.error.code, p.error.path || undefined);
      const room = targetRoomId(p.value);
      if (!room.ok) return toolError(room.error.code, room.error.path || undefined);
      if (!isRoomAllowed(room.value)) return toolError("not_found");
      const roomId = room.value;
      const { status: s } = await getStatusCached(env, roomId, () => roomStub(env, roomId).status());
      return text(JSON.stringify(s), { structuredContent: { ...s } });
    }
    case MCP_TOOLS.reportFix: {
      const r = await stageClaim(env, bearer, null, a, ip);
      return r.status === 202 ? text("accepted") : toolError((r.body as { error: string }).error, (r.body as { path?: string }).path);
    }
    case MCP_TOOLS.reportOutcome: {
      const o = a as { room?: unknown; receipts?: unknown };
      if (typeof o !== "object" || o === null || typeof o.room !== "string" || !parseRoomId(o.room).ok)
        return toolError("bad_format", "room");
      const r = await submitReceipts(env, bearer, o.room, { receipts: o.receipts }, ip);
      return r.status === 200 ? text("ok") : toolError((r.body as { error: string }).error, (r.body as { path?: string }).path);
    }
    default:
      return toolError("not_found");
  }
}

function buildServer(env: Env, bearer: string | null, ip: string): Server {
  const server = new Server({ name: "convergent-memory", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({ tools: MCP_TOOL_DEFS as unknown as never[] }));
  server.setRequestHandler("tools/call", async (req) => {
    try {
      return (await callTool(env, bearer, ip, req.params.name, req.params.arguments)) as never;
    } catch {
      metrics.inc("internal_errors");
      return toolError("unavailable") as never;
    }
  });
  return server;
}

export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  metrics.inc("mcp_requests");
  let req = request;
  if (request.method === "POST") {
    try {
      const body = await readBodyText(request, BODY_LIMITS.mcp);
      req = new Request(request.url, { method: "POST", headers: request.headers, body });
    } catch (e) {
      if (e instanceof BodyTooLarge) return apiError("payload_too_large", 413);
      throw e;
    }
  }
  // R8: enforce per-IP rate limit BEFORE verifyToken so forged bearer tokens cannot spam PrincipalDOs;
  // valid tokens refund their read-limiter slot immediately.
  const ip = clientIp(request, env);
  const wait = readLimiters.ip.take(ip);
  if (wait > 0) {
    metrics.inc("quota_exceeded");
    return new Response(JSON.stringify({ error: "quota_exceeded" }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(Math.max(1, wait)) },
    });
  }
  const bearer = bearerToken(request);
  if (bearer) {
    let verified = false;
    try {
      verified = (await verifyToken(env, bearer)) !== null;
    } catch {
      verified = false;
    }
    if (verified) readLimiters.ip.refund(ip);
  }
  const handler = createMcpHandler(() => buildServer(env, bearer, ip), {
    route: "/mcp",
    corsOptions: false,
    // Browser Origins are irrelevant here: every write needs a bearer token, reads are public.
    allowedOriginHostnames: "*",
  });
  return handler(req, env, ctx);
}
