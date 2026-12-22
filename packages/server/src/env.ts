/**
 * Worker environment (bindings declared in wrangler.jsonc).
 * Owned by T0. Optional adapter settings are read only by the adapter selected via ADAPTER.
 */

import type { AdapterName } from "@cm/shared";
import type { LogDO } from "./log/LogDO";
import type { PrincipalDO } from "./principal/PrincipalDO";
import type { RoomDO } from "./room/RoomDO";

export interface Env {
  ROOM: DurableObjectNamespace<RoomDO>;
  PRINCIPAL: DurableObjectNamespace<PrincipalDO>;
  LOG: DurableObjectNamespace<LogDO>;
  /** "cloudflare" | "workerd": selects digest-cache, promotion-events and model-provider adapters. Required (fail closed if unset). */
  ADAPTER: AdapterName;
  /**
   * Self-hosted only: comma-separated trusted reverse-proxy IPs/CIDRs (or "*" / "1" when behind a trusted LB whose
   * network IP is not exposed to workerd). X-Forwarded-For / X-Real-IP are ignored unless this is set (R13).
   */
  TRUSTED_PROXIES?: string;
  /** Promotion-events adapter: HTTP webhook (the dream worker's POST /events). No Queues in a cluster. */
  EVENTS_WEBHOOK_URL?: string;
  /** Dream worker POST /receipts. Default: EVENTS_WEBHOOK_URL with its last segment replaced (adapters/events.ts). */
  EVENTS_RECEIPTS_URL?: string;
  /** Bearer token presented on EVENTS_WEBHOOK_URL / EVENTS_RECEIPTS_URL (must equal the dream worker's EVENTS_TOKEN). */
  EVENTS_TOKEN?: string;
  /**
   * Transparency log: REQUIRED secret, base64url PKCS#8 Ed25519 key signing every tree head. Without it the log fails
   * closed (GET /v1/log/head and /v1/log/consistency answer 503; nothing unsigned is served).
   */
  LOG_SIGNING_KEY?: string;
  /** External root publication: each signed tree head is POSTed here (log/publish.ts). Unset = pull-based only. */
  LOG_PUBLISH_URL?: string;
  /** Bearer token for LOG_PUBLISH_URL. */
  LOG_PUBLISH_TOKEN?: string;
  /**
   * Self-hosted only: bearer secret (>= 32 chars) the dream worker presents on /v1/internal/rooms/* (RoomsService over
   * HTTP, adapters/rooms-http.ts). Unset = those routes are 404.
   */
  ROOMS_RPC_TOKEN?: string;
  /**
   * Self-hosted only: comma-separated source addresses (exact IPv4/IPv6 or IPv4 CIDR) allowed to reach
   * /v1/internal/rooms/*. The address is the LAST X-Forwarded-For entry (appended by our own LB; cf-connecting-ip is
   * ignored). Unset = no source check (token only). A request from any other source gets 404. The LB should also
   * serve the route on a separate internal listener only (deploy/local-cluster/Caddyfile).
   */
  INTERNAL_ALLOWED_IPS?: string;
  /** Principal verification: DNS-over-HTTPS JSON resolver. Default https://cloudflare-dns.com/dns-query. */
  DOH_RESOLVER_URL?: string;
  /** Principal verification: GitHub REST API base. Default https://api.github.com. */
  GITHUB_API_URL?: string;
  /** Principal verification: GitHub Actions OIDC JWKS URL. Default https://token.actions.githubusercontent.com/.well-known/jwks. */
  GITHUB_OIDC_JWKS_URL?: string;
  /** Principal verification: expected GitHub Actions OIDC issuer. Default https://token.actions.githubusercontent.com. */
  GITHUB_OIDC_ISSUER?: string;
  /** Principal verification: expected GitHub Actions OIDC audience. Default blindfold. */
  GITHUB_OIDC_AUDIENCE?: string;
  /**
   * Principal verification: REQUIRED secret (>= 32 chars) keying the stateless challenge nonces (N2): nonce =
   * HMAC-SHA256(secret, {org, pubkey, epoch}). Unset or short = POST /v1/principals/verify[/complete] answer 503.
   * Rotating it invalidates challenges that are published but not yet completed (orgs re-run verify-start).
   */
  VERIFY_CHALLENGE_SECRET?: string;
  /**
   * Sandbox adapter: external probe runner OUTSIDE workerd (container/VM). Unset = no sandbox, so tier-2
   * clusters never pass the sandbox re-check and never promote.
   */
  SANDBOX_URL?: string;
  SANDBOX_TOKEN?: string;
  /**
   * Comma- or whitespace-separated founding (pre-trusted) org ids for the nightly reputation computation
   * (RoomsService.computeReputation). Founders get their bootstrap trust even with zero receipt edges. Default empty.
   */
  FOUNDING_PRINCIPALS?: string;
  /**
   * Operator secret (>= 32 chars) for /v1/admin/principals/* (revoke agent keys, audited reputation override).
   * Orgs complete verification and mint tokens themselves (org-held keys). Unset = those routes are 404. See
   * gateway/admin.ts.
   */
  ADMIN_TOKEN?: string;
  /**
   * Read-only operator secret (>= 32 chars) for GET /v1/metrics (the dashboard uses it instead of ADMIN_TOKEN, which
   * can override reputation). Unset = /v1/metrics is 404. ADMIN_TOKEN no longer opens /v1/metrics.
   */
  METRICS_TOKEN?: string;
  /** Model provider adapter (dream worker / offline jobs only). */
  MODEL_API_URL?: string;
  MODEL_API_KEY?: string;
}

type ServerEnv = Env;

// Make `env` / `exports` from "cloudflare:workers" (and "cloudflare:test") typed project-wide.
declare global {
  namespace Cloudflare {
    interface Env extends ServerEnv {}
    interface GlobalProps {
      mainModule: typeof import("./index");
      durableNamespaces: "RoomDO" | "PrincipalDO" | "LogDO";
    }
  }
}
