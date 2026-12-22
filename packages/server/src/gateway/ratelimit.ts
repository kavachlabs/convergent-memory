/**
 * In-memory token buckets for unauthenticated, state-creating routes (POST /v1/principals/verify).
 *
 * Why: verify is unauthenticated and each distinct org id addresses (and writes) its own Principal DO, so an
 * unthrottled caller could mint Durable Objects at will. Controls, in order:
 *   1. strict org-id validation BEFORE any DO is addressed (parseVerifyRequest + isVerifiableDomain in
 *      @cm/shared: public-shaped TLD, no special-use names, ORG_ID_RE);
 *   2. per-client-IP bucket (VERIFY_LIMITS.ip), per-org bucket (VERIFY_LIMITS.org), per-registrable-domain bucket
 *      (VERIFY_LIMITS.domain, R1) and a per-isolate global bucket (VERIFY_LIMITS.global) here; 429 + Retry-After
 *      when empty.
 * Scope: per gateway isolate (one per workerd process / Cloudflare isolate). That bounds DO creation per
 * node; it is not a global limit. Put a CDN/WAF rate rule in front for a hard global cap.
 * Client IP: CF-Connecting-IP on Cloudflare; on a self-hosted cluster the LAST X-Forwarded-For entry (the
 * one appended by our own load balancer, which clients cannot forge).
 */

import { sourceAllowed } from "../adapters/rooms-http";

export interface BucketSpec {
  /** Burst size. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSec: number;
}

export const VERIFY_LIMITS = {
  /** 5 starts per IP, then one every 30 s. */
  ip: { capacity: 5, refillPerSec: 1 / 30 },
  /** R7: 3 requests per (org, pubkey) across start/complete, then one every 10 minutes. */
  org: { capacity: 3, refillPerSec: 1 / 600 },
  /** R7: separate larger per-org budget for verify/complete (15 per org, then one every 10 minutes). */
  completeOrg: { capacity: 15, refillPerSec: 1 / 600 },
  /**
   * R1 (review 3): per registrable domain (independenceKey), so one domain cannot mint many sibling subdomain orgs
   * quickly. Start and complete both take a token: 20 requests, then one every 10 minutes. gh: orgs key by themselves.
   */
  domain: { capacity: 20, refillPerSec: 1 / 600 },
  /** 60 starts per isolate, then 1 per second. */
  global: { capacity: 60, refillPerSec: 1 },
} as const satisfies Record<string, BucketSpec>;

/**
 * Unauthenticated READ routes (room digest / status / metrics, MCP lookups, log): per client IP. Generous for a
 * real client (digests are ETag-cached), tight enough that a loop cannot hammer the Room DOs. Cache hits count too.
 */
export const READ_LIMITS = {
  /** 120 reads per IP burst, then 4 per second. */
  ip: { capacity: 120, refillPerSec: 4 },
} as const satisfies Record<string, BucketSpec>;

/**
 * R8: Per-IP gate applied BEFORE verifyToken (which routes to PrincipalDO). Valid tokens refund their token;
 * forged/invalid bearer tokens exhaust the bucket and are rejected with 429 before touching any DO.
 */
export const AUTH_LIMITS = {
  ip: { capacity: 120, refillPerSec: 4 },
} as const satisfies Record<string, BucketSpec>;

export class TokenBuckets {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly spec: BucketSpec,
    private readonly maxKeys = 10_000,
  ) {}

  /** Take one token for `key`. Returns 0 on success, else the seconds until a token is available. */
  take(key: string, now = Date.now()): number {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.evict(now);
      b = { tokens: this.spec.capacity, at: now };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.spec.capacity, b.tokens + ((now - b.at) / 1000) * this.spec.refillPerSec);
    b.at = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) / this.spec.refillPerSec);
  }

  /** Refund 1 token (e.g. R8: valid bearer token after pre-auth IP check). */
  refund(key: string, now = Date.now()): void {
    const b = this.buckets.get(key);
    if (!b) return;
    b.tokens = Math.min(this.spec.capacity, b.tokens + ((now - b.at) / 1000) * this.spec.refillPerSec + 1);
    b.at = now;
  }

  /** Drop full buckets (they hold no state worth keeping); if still too many, drop the oldest half. */
  private evict(now: number): void {
    for (const [k, b] of this.buckets) {
      if (b.tokens + ((now - b.at) / 1000) * this.spec.refillPerSec >= this.spec.capacity) this.buckets.delete(k);
    }
    if (this.buckets.size >= this.maxKeys) {
      let n = Math.floor(this.buckets.size / 2);
      for (const k of this.buckets.keys()) {
        if (n-- <= 0) break;
        this.buckets.delete(k);
      }
    }
  }

  reset(): void {
    this.buckets.clear();
  }
}

export const readLimiters = { ip: new TokenBuckets(READ_LIMITS.ip) };
export const authLimiters = { ip: new TokenBuckets(AUTH_LIMITS.ip) };

export const verifyLimiters = {
  ip: new TokenBuckets(VERIFY_LIMITS.ip),
  org: new TokenBuckets(VERIFY_LIMITS.org),
  completeOrg: new TokenBuckets(VERIFY_LIMITS.completeOrg),
  domain: new TokenBuckets(VERIFY_LIMITS.domain),
  global: new TokenBuckets(VERIFY_LIMITS.global),
  reset(): void {
    this.ip.reset();
    this.org.reset();
    this.completeOrg.reset();
    this.domain.reset();
    this.global.reset();
    readLimiters.ip.reset(); // test harnesses reset one object
    authLimiters.ip.reset();
  },
};

/**
 * The caller's address for per-IP limits (R13: fail closed when ADAPTER is unset/unknown or when self-hosted
 * TRUSTED_PROXIES is unset):
 *  - ADAPTER === "cloudflare": trusts CF-Connecting-IP only (never falls back to XFF/x-real-ip).
 *  - ADAPTER === "workerd": trusts XFF / x-real-ip ONLY when TRUSTED_PROXIES is set (strips trusted proxy hops
 *    from the right of XFF); otherwise returns "unknown".
 *  - unset / unknown ADAPTER: returns "unknown".
 */
export function clientIp(request: Request, env: { ADAPTER?: string; TRUSTED_PROXIES?: string }): string {
  if (env.ADAPTER === "cloudflare") {
    return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  }
  if (env.ADAPTER !== "workerd") return "unknown";
  const trusted = env.TRUSTED_PROXIES?.trim() ?? "";
  if (!trusted) return "unknown";
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) {
      if (trusted === "*" || trusted === "1" || trusted === "true") return parts[parts.length - 1]!;
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!sourceAllowed(parts[i]!, trusted)) return parts[i]!;
      }
      return parts[0]!;
    }
  }
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}
