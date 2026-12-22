/** Small HTTP helpers: JSON responses, bounded body reads, header hygiene, DO RPC retry. */

import { INTERNAL_HEADER_PREFIX, type ApiErrorBody, type ApiErrorCode, type Result } from "@cm/shared";
import { metrics } from "./metrics";

export const BODY_LIMITS = {
  /** Claim <= 4096 bytes plus signature and envelope. */
  stage: 8 * 1024,
  /** 100 receipts at ~400 bytes. */
  receipts: 64 * 1024,
  verify: 1024,
  wsTicket: 256,
  mcp: 64 * 1024,
} as const;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

export function apiError(code: ApiErrorCode, status: number, path?: string): Response {
  const body: ApiErrorBody = path === undefined ? { error: code } : { error: code, path };
  return json(body, status);
}

/** HTTP status for a validation failure. */
export function validationStatus(code: string): number {
  return code === "too_large" ? 413 : 400;
}

export function validationResponse(r: Extract<Result<unknown>, { ok: false }>): Response {
  return apiError(r.error.code, validationStatus(r.error.code), r.error.path || undefined);
}

export class BodyTooLarge extends Error {}

/** Read a request body as text, refusing more than `max` bytes (checks Content-Length, then counts the stream). */
export async function readBodyText(request: Request, max: number): Promise<string> {
  const cl = request.headers.get("content-length");
  if (cl !== null) {
    const n = Number(cl);
    if (!Number.isFinite(n) || n < 0) throw new BodyTooLarge();
    if (n > max) throw new BodyTooLarge();
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function bearerToken(request: Request): string | null {
  const h = request.headers.get("authorization");
  if (!h || !h.startsWith("Bearer ")) return null;
  return h.slice(7).trim() || null;
}

/**
 * Copy of the headers without any client-supplied `x-cm-*` (INTERNAL_HEADER_PREFIX): those are
 * gateway-to-room attestations (INTERNAL_HEADERS) and must only ever be set by the gateway.
 */
export function stripInternalHeaders(h: Headers): Headers {
  const out = new Headers();
  h.forEach((v, k) => {
    if (!k.toLowerCase().startsWith(INTERNAL_HEADER_PREFIX)) out.append(k, v);
  });
  return out;
}

/** Strong ETag for a digest version: `"<digest_version>"`. */
export const digestEtag = (v: number): string => `"${v}"`;

/** RFC 9110 If-None-Match (weak comparison): true if the header lists `etag` or "*". */
export function ifNoneMatchHits(header: string | null, etag: string): boolean {
  if (header === null) return false;
  const want = etag.replace(/^W\//, "");
  return header.split(",").some((t) => {
    const x = t.trim();
    return x === "*" || x.replace(/^W\//, "") === want;
  });
}

/** Call a DO RPC; on failure retry once with the same arguments (callers pass the same opId). */
export async function rpc<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    metrics.inc("do_rpc_retries");
    return await fn();
  }
}

/** Constant-time string comparison (length leaks only). */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/**
 * Operator auth: `Authorization: Bearer <ADMIN_TOKEN>`. 404 when ADMIN_TOKEN is unset or short (nothing
 * is exposed on a default deployment), 401 on a bad token, null when authorised.
 */
export function operatorAuth(request: Request, adminToken: string | undefined): Response | null {
  if (!adminToken || adminToken.length < 32) return apiError("not_found", 404);
  const auth = request.headers.get("authorization") ?? "";
  if (!safeEqual(auth, `Bearer ${adminToken}`)) return apiError("unauthorized", 401);
  return null;
}
