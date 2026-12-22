/**
 * HTTP transport for RoomsService (lane F3, spec section 9 / review M9).
 *
 * On Cloudflare the dream worker calls RoomsService over a service binding (RPC). A workerd cluster cannot declare
 * service bindings in a wrangler config, so self-hosted the dream worker calls the same methods over HTTP instead:
 *
 *   POST /v1/internal/rooms/{method}   body {"args": [...]}   ->  {"result": ...}
 *   Authorization: Bearer <ROOMS_RPC_TOKEN>
 *
 * Self-hosted, serve it on an internal-only LB listener, never the public one, and set INTERNAL_ALLOWED_IPS (404 from
 * any other source address). 404 when ROOMS_RPC_TOKEN is unset or shorter than 32 characters (the default: nothing is exposed), 401 on a bad
 * token (constant time). Only the RoomsService methods below are reachable; none returns staged claim content.
 */

import type { Env } from "../env";
import { RoomsService } from "../rooms-service";

export const ROOMS_RPC_PREFIX = "/v1/internal/rooms/";
export const ROOMS_RPC_MAX_BODY = 1 << 20;

/** Settings read from the worker env (ROOMS_RPC_TOKEN, declared in env.ts). */
export type RoomsRpcEnv = Pick<Env, "ROOMS_RPC_TOKEN" | "INTERNAL_ALLOWED_IPS">;

/**
 * Source address as appended by our own LB (last untrusted X-Forwarded-For entry, or x-real-ip; never the
 * client-settable cf-connecting-ip). Fails closed ("") unless TRUSTED_PROXIES is set (R13).
 */
export function internalSourceIp(request: Request, env?: { TRUSTED_PROXIES?: string }): string {
  const trusted = env?.TRUSTED_PROXIES?.trim() ?? "";
  if (!trusted) return "";
  const xff = request.headers.get("x-forwarded-for");
  const parts = xff ? xff.split(",").map((s) => s.trim()).filter(Boolean) : [];
  if (parts.length) {
    if (trusted === "*" || trusted === "1" || trusted === "true") return parts[parts.length - 1]!;
    for (let i = parts.length - 1; i >= 0; i--) {
      if (!sourceAllowed(parts[i]!, trusted)) return parts[i]!;
    }
    return parts[0]!;
  }
  return request.headers.get("x-real-ip")?.trim() ?? "";
}

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  let n = 0;
  for (let i = 1; i <= 4; i++) {
    const o = Number(m[i]);
    if (o > 255) return null;
    n = n * 256 + o;
  }
  return n;
}

function ipv6ToBigInt(raw: string): bigint | null {
  let ip = raw.trim();
  if (!ip || ip.includes("%")) return null;
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (!ip.includes(":")) return null;
  const dbl = ip.indexOf("::");
  if (dbl !== -1 && ip.indexOf("::", dbl + 1) !== -1) return null;
  const expandSide = (side: string, allowV4: boolean): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (allowV4 && i === parts.length - 1 && p.includes(".")) {
        const v4 = ipv4ToInt(p);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return null;
        out.push(Number.parseInt(p, 16));
      }
    }
    return out;
  };
  let groups: number[];
  if (dbl !== -1) {
    const left = expandSide(ip.slice(0, dbl), false);
    const right = expandSide(ip.slice(dbl + 2), true);
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    const all = expandSide(ip, true);
    if (!all || all.length !== 8) return null;
    groups = all;
  }
  let v = 0n;
  for (const g of groups) v = (v << 16n) | BigInt(g);
  return v;
}

/** True when `ip` equals an entry of the comma-separated `allow` list, or falls in an IPv4/IPv6 CIDR entry. */
export function sourceAllowed(ip: string, allow: string): boolean {
  if (!ip) return false;
  const x4 = ipv4ToInt(ip);
  const x6 = x4 === null ? ipv6ToBigInt(ip) : null;
  if (x4 === null && x6 === null) return false;
  for (const raw of allow.split(",")) {
    const e = raw.trim();
    if (!e) continue;
    const slash = e.indexOf("/");
    if (slash < 0) {
      const a4 = ipv4ToInt(e);
      if (a4 !== null && x4 !== null) {
        if (a4 === x4) return true;
        continue;
      }
      const a6 = ipv6ToBigInt(e);
      if (a6 !== null && x6 !== null && a6 === x6) return true;
      continue;
    }
    const addr = e.slice(0, slash);
    const bitsStr = e.slice(slash + 1);
    if (!/^\d{1,3}$/.test(bitsStr)) continue;
    const bits = Number(bitsStr);
    const base4 = ipv4ToInt(addr);
    if (base4 !== null && x4 !== null) {
      if (bits < 0 || bits > 32) continue;
      const size = 2 ** (32 - bits);
      if (Math.floor(base4 / size) === Math.floor(x4 / size)) return true;
      continue;
    }
    const base6 = ipv6ToBigInt(addr);
    if (base6 !== null && x6 !== null) {
      if (bits < 0 || bits > 128) continue;
      if (bits === 0 || ((base6 ^ x6) >> BigInt(128 - bits)) === 0n) return true;
    }
  }
  return false;
}

const METHODS = [
  "retireBySection",
  "retireMerged",
  "warmDigest",
  "setReputation",
  "computeReputation",
  "orgPublicKeys",
  "failureStats",
  "publishRoot",
] as const;
type Method = (typeof METHODS)[number];

const reply = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Constant-time comparison of two secrets of any length (compares SHA-256 digests). */
export async function tokenEquals(got: string, want: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(got)), crypto.subtle.digest("SHA-256", enc.encode(want))]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i]! ^ y[i]!;
  return d === 0;
}

export async function handleRoomsRpc(request: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  const token = env.ROOMS_RPC_TOKEN;
  if (typeof token !== "string" || token.length < 32) return reply({ error: "not_found" }, 404);
  // N9: workerd serves one HTTP listener per service, so the route cannot move to its own port here. The LB serves it on
  // a separate internal listener only, and the node also refuses any other source address when INTERNAL_ALLOWED_IPS is set.
  const allow = env.INTERNAL_ALLOWED_IPS;
  if (typeof allow === "string" && allow.trim() !== "" && !sourceAllowed(internalSourceIp(request, env), allow))
    return reply({ error: "not_found" }, 404);
  const auth = request.headers.get("authorization") ?? "";
  if (!(await tokenEquals(auth, `Bearer ${token}`))) return reply({ error: "unauthorized" }, 401);
  if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
  const method = path.slice(ROOMS_RPC_PREFIX.length) as Method;
  if (!(METHODS as readonly string[]).includes(method)) return reply({ error: "not_found" }, 404);

  const text = await request.text();
  if (text.length > ROOMS_RPC_MAX_BODY) return reply({ error: "payload_too_large" }, 413);
  let args: unknown[];
  try {
    const body = text ? (JSON.parse(text) as { args?: unknown }) : {};
    args = Array.isArray(body.args) ? body.args : [];
  } catch {
    return reply({ error: "bad_format" }, 400);
  }
  const svc = new RoomsService(ctx, env);
  try {
    const fn = svc[method] as (...a: unknown[]) => Promise<unknown>;
    const result = await fn.apply(svc, args);
    return reply({ result: result === undefined ? null : result });
  } catch (e) {
    return reply({ error: "internal", message: e instanceof Error ? e.message.slice(0, 200) : "error" }, 500);
  }
}
