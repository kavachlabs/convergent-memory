/**
 * Self-hosted, internet-hardened HTTP server for the Product Hunt demo and
 * Public Weekend "Poison the Room" CTF (`127.0.0.1:4174` locally, `0.0.0.0:8080` in container).
 * Serves the interactive app, per-session isolated engine/graph/playground endpoints,
 * live Acme demo docs, `/ui/*` tokens, and rendered media assets.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { renderChangelog, renderQuickstart } from "@cm/demo-site";
import { GALLERY_MANIFEST, renderDemoJs, renderDemoPage } from "./app";
import type { AttackPresetId, DemoEngine } from "./engine";
import { VALID_GRAPH_ACTIONS, type GraphActionId, type TrustGraphSandbox } from "./graph";
import {
  PlaygroundValidationError,
  convergePlaygroundScenario,
  execPlaygroundHttp,
  getPlaygroundDocs,
  getSessionProof,
  listPlaygroundScenarios,
  runPlaygroundAutoLoop,
  type ExecHttpInput,
} from "./playground";
import {
  SessionStore,
  extractSessionId,
  formatSessionCookie,
  type DemoSession,
  type SessionStoreOptions,
} from "./sessions";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UI_ROOT_DEV = resolve(PKG_ROOT, "../ui-tokens");
const UI_ROOT_DIST = resolve(PKG_ROOT, "dist/ui");
const ASSETS_ROOT = resolve(PKG_ROOT, "assets");

export const MAX_JSON_BODY_BYTES = 16 * 1024; // Strict 16 KiB request body limit
export const DEFAULT_RATE_LIMIT_BURST = 60;
export const DEFAULT_RATE_LIMIT_REFILL_PER_SEC = 2;
export const DEFAULT_RATE_LIMIT_MAX_IPS = 10_000;

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

const UI_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const ASSET_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".mp4": "video/mp4",
};

export interface RateLimitConfig {
  burst?: number;
  refillPerSec?: number;
  maxIps?: number;
  trustProxy?: boolean;
}

export class IpRateLimiter {
  readonly burst: number;
  readonly refillPerSec: number;
  readonly maxIps: number;
  private readonly buckets = new Map<string, { tokens: number; lastMs: number }>();

  constructor(cfg: RateLimitConfig = {}) {
    this.burst = cfg.burst ?? DEFAULT_RATE_LIMIT_BURST;
    this.refillPerSec = cfg.refillPerSec ?? DEFAULT_RATE_LIMIT_REFILL_PER_SEC;
    this.maxIps = Math.max(1, cfg.maxIps ?? DEFAULT_RATE_LIMIT_MAX_IPS);
  }

  get size(): number {
    return this.buckets.size;
  }

  consume(
    ip: string,
    nowMs = Date.now(),
  ): { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number } {
    const key = ip || "unknown";
    let bucket = this.buckets.get(key);
    if (bucket) {
      // Refresh LRU insertion order
      this.buckets.delete(key);
      const elapsedSec = Math.max(0, (nowMs - bucket.lastMs) / 1000);
      bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSec * this.refillPerSec);
      bucket.lastMs = nowMs;
    } else {
      if (this.buckets.size >= this.maxIps) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      bucket = { tokens: this.burst, lastMs: nowMs };
    }

    if (bucket.tokens < 1) {
      this.buckets.set(key, bucket);
      const needed = 1 - bucket.tokens;
      const retryAfterSeconds =
        this.refillPerSec > 0 ? Math.max(1, Math.ceil(needed / this.refillPerSec)) : 60;
      return { ok: false, retryAfterSeconds };
    }

    bucket.tokens -= 1;
    this.buckets.set(key, bucket);
    return { ok: true, remaining: Math.floor(bucket.tokens) };
  }
}

export function parseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { host: string; port: number } {
  let host = env.HOST || "127.0.0.1";
  let port = Number(env.PORT || 4174);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--host" && argv[i + 1]) {
      host = argv[++i]!;
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (arg === "--port" && argv[i + 1]) {
      port = Number(argv[++i]!);
    } else if (arg.startsWith("--port=")) {
      port = Number(arg.slice("--port=".length));
    }
  }
  return { host, port };
}

export function extractClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const flyIp = req.headers["fly-client-ip"];
    if (typeof flyIp === "string" && flyIp.trim()) return flyIp.trim();
    const xff = req.headers["x-forwarded-for"];
    const rawXff = Array.isArray(xff) ? xff[0] : xff;
    if (typeof rawXff === "string" && rawXff.trim()) {
      const first = rawXff.split(",")[0]?.trim();
      if (first) return first;
    }
  }
  return req.socket.remoteAddress || "127.0.0.1";
}

export function readSafeStatic(
  root: string,
  prefix: string,
  pathname: string,
  types: Record<string, string>,
): { body: Buffer; type: string } | null {
  if (!pathname.startsWith(prefix)) return null;
  let rel: string;
  try {
    rel = decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    return null;
  }
  if (!rel || rel.includes("\0") || rel.includes("\\") || rel.startsWith("/")) return null;
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.startsWith("."))) return null;
  const type = types[extname(rel).toLowerCase()];
  if (!type) return null;
  try {
    const base = realpathSync(root);
    const full = realpathSync(resolve(base, rel));
    if (!full.startsWith(base + sep)) return null;
    return { body: readFileSync(full), type };
  } catch {
    return null;
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
  compact = false,
): void {
  const payload = compact ? JSON.stringify(body) : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendBytes(
  res: ServerResponse,
  status: number,
  body: Buffer | string,
  type: string,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": type,
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

class BodyTooLargeError extends Error {
  constructor() {
    super("body_too_large");
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const declaredLen = Number(req.headers["content-length"]);
  const hardDestroyCap = Math.max(maxBytes * 16, 262_144);
  if (Number.isFinite(declaredLen) && declaredLen > hardDestroyCap) {
    req.destroy();
    throw new BodyTooLargeError();
  }

  const chunks: Buffer[] = [];
  let len = 0;
  let tooLarge = Number.isFinite(declaredLen) && declaredLen > maxBytes;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    len += buf.length;
    if (len > hardDestroyCap) {
      req.destroy();
      throw new BodyTooLargeError();
    }
    if (len > maxBytes) {
      tooLarge = true;
    } else if (!tooLarge) {
      chunks.push(buf);
    }
  }

  if (tooLarge) throw new BodyTooLargeError();
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
}

export interface DemoServerOptions {
  port?: number;
  host?: string;
  maxBodyBytes?: number;
  rateLimit?: RateLimitConfig;
  sessions?: SessionStoreOptions;
  now?: () => number;
}

export interface DemoServer {
  server: Server;
  engine: DemoEngine;
  graph: TrustGraphSandbox;
  sessions: SessionStore;
  rateLimiter: IpRateLimiter;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startDemoServer(
  portOrOpts: number | DemoServerOptions = {},
): Promise<DemoServer> {
  const opts: DemoServerOptions =
    typeof portOrOpts === "number" ? { port: portOrOpts } : portOrOpts;
  const port = opts.port ?? Number(process.env.PORT || 4174);
  const host = opts.host ?? (process.env.HOST || "127.0.0.1");
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_JSON_BODY_BYTES;
  const trustProxy = opts.rateLimit?.trustProxy ?? process.env.TRUST_PROXY === "1";
  const rateLimiter = new IpRateLimiter(opts.rateLimit);
  const nowFn = opts.now ?? Date.now;

  const sessions = new SessionStore({
    ...opts.sessions,
    now: opts.sessions?.now ?? nowFn,
  });
  const defaultSession = await sessions.createStandalone("default_session_0");

  const uiRoot = existsSync(join(UI_ROOT_DIST, "index.css")) ? UI_ROOT_DIST : UI_ROOT_DEV;
  const distCssPath = join(PKG_ROOT, "dist/app.css");
  const srcCssPath = join(PKG_ROOT, "src/styles.css");
  const stylesPath = existsSync(srcCssPath) ? srcCssPath : distCssPath;
  const appJs = renderDemoJs();

  async function resolveApiSession(req: IncomingMessage): Promise<{
    session: DemoSession;
    cookieHeaders: Record<string, string>;
  }> {
    const extracted = extractSessionId(req);
    const { session, created } = await sessions.getOrCreate(extracted.sessionId, nowFn());
    const cookieHeaders: Record<string, string> =
      extracted.source === "generated" || created
        ? { "set-cookie": formatSessionCookie(session.id) }
        : {};
    return { session, cookieHeaders };
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      if (method === "GET" && path === "/healthz") {
        sessions.pruneExpired(nowFn());
        const exposed = defaultSession.engine.publicState().exposed + sessions.totalExposed();
        return sendJson(res, 200, { ok: exposed === 0, exposed }, {}, true);
      }

      if (method === "GET" && path === "/") {
        const extracted = extractSessionId(req);
        if (extracted.source !== "generated") {
          sessions.getIfExists(extracted.sessionId, nowFn());
        }
        const cookieHeaders: Record<string, string> =
          extracted.source !== "cookie"
            ? { "set-cookie": formatSessionCookie(extracted.sessionId) }
            : {};
        const hasVideo = existsSync(join(ASSETS_ROOT, "hero-demo-90s.mp4"));
        const galleryFiles = GALLERY_MANIFEST.map((g) => g.file).filter((f) =>
          existsSync(join(ASSETS_ROOT, "gallery", f)),
        );
        return sendBytes(
          res,
          200,
          renderDemoPage({ hasVideo, galleryFiles }),
          "text/html; charset=utf-8",
          cookieHeaders,
        );
      }

      if (method === "GET" && path === "/app.css") {
        return sendBytes(res, 200, readFileSync(stylesPath), "text/css; charset=utf-8");
      }

      if (method === "GET" && path === "/app.js") {
        return sendBytes(res, 200, appJs, "application/javascript; charset=utf-8");
      }

      if (method === "GET" && path === "/favicon.svg") {
        const hit = readSafeStatic(uiRoot, "/ui/", "/ui/brand/favicon.svg", UI_TYPES);
        return hit
          ? sendBytes(res, 200, hit.body, hit.type)
          : sendJson(res, 404, { error: "not_found" });
      }

      if (method === "GET" && path.startsWith("/ui/")) {
        const hit = readSafeStatic(uiRoot, "/ui/", path, UI_TYPES);
        return hit
          ? sendBytes(res, 200, hit.body, hit.type)
          : sendJson(res, 404, { error: "not_found" });
      }

      if (method === "GET" && path.startsWith("/assets/")) {
        const hit = readSafeStatic(ASSETS_ROOT, "/assets/", path, ASSET_TYPES);
        return hit
          ? sendBytes(res, 200, hit.body, hit.type)
          : sendJson(res, 404, { error: "not_found" });
      }

      if (method === "GET" && path === "/demo-docs/quickstart") {
        const extracted = extractSessionId(req);
        const existing =
          extracted.source !== "generated"
            ? sessions.getIfExists(extracted.sessionId, nowFn())
            : null;
        const variant = existing ? existing.engine.publicState().docsVariant : "stale";
        return sendBytes(res, 200, renderQuickstart(variant), "text/html; charset=utf-8");
      }
      if (method === "GET" && path === "/demo-docs/changelog") {
        return sendBytes(res, 200, renderChangelog(), "text/html; charset=utf-8");
      }

      // Per-session GET /api/* routes
      if (method === "GET" && path === "/api/state") {
        const { session, cookieHeaders } = await resolveApiSession(req);
        return sendJson(res, 200, session.engine.publicState(), cookieHeaders);
      }
      if (method === "GET" && path === "/api/digest") {
        const { session, cookieHeaders } = await resolveApiSession(req);
        return sendJson(res, 200, session.engine.publicState().digest, cookieHeaders);
      }
      if (method === "GET" && path === "/api/graph") {
        const { session, cookieHeaders } = await resolveApiSession(req);
        return sendJson(res, 200, session.graph.snapshot(), cookieHeaders);
      }
      if (method === "GET" && path.startsWith("/api/proof/")) {
        const { session, cookieHeaders } = await resolveApiSession(req);
        const claimId = decodeURIComponent(path.slice("/api/proof/".length));
        const proof = getSessionProof(session, claimId);
        return proof
          ? sendJson(res, 200, proof, cookieHeaders)
          : sendJson(res, 404, { error: "proof_not_found" }, cookieHeaders);
      }
      if (method === "GET" && path === "/api/playground/scenarios") {
        const { session, cookieHeaders } = await resolveApiSession(req);
        return sendJson(res, 200, { scenarios: listPlaygroundScenarios(session) }, cookieHeaders);
      }
      if (method === "GET" && path === "/api/playground/docs") {
        const { session, cookieHeaders } = await resolveApiSession(req);
        return sendJson(res, 200, getPlaygroundDocs(session), cookieHeaders);
      }

      // Per-IP token-bucket rate limit on all POST /api/* mutations
      if (method === "POST" && path.startsWith("/api/")) {
        const clientIp = extractClientIp(req, trustProxy);
        const rl = rateLimiter.consume(clientIp, nowFn());
        if (!rl.ok) {
          return sendJson(
            res,
            429,
            { error: "rate_limited", retryAfterSeconds: rl.retryAfterSeconds },
            { "retry-after": String(rl.retryAfterSeconds) },
          );
        }
      }

      if (method === "POST" && path === "/api/attack") {
        const body = (await readJsonBody(req, maxBodyBytes)) as {
          preset?: AttackPresetId;
          payload?: unknown;
          org?: string;
          vendor?: string;
        };
        const { session, cookieHeaders } = await resolveApiSession(req);
        const result = await session.engine.attemptAttack(body);
        return sendJson(res, 200, result, cookieHeaders);
      }
      if (method === "POST" && path === "/api/converge/step") {
        const raw = await readJsonBody(req, maxBodyBytes);
        const body = isPlainObject(raw) ? (raw as { step?: 1 | 2 | 3 | "all" }) : {};
        const { session, cookieHeaders } = await resolveApiSession(req);
        if (body.step === "all") {
          await session.engine.stageHonestOrg(1);
          await session.engine.stageHonestOrg(2);
          const last = await session.engine.stageHonestOrg(3);
          return sendJson(res, 200, last, cookieHeaders);
        }
        const step = body.step === 1 || body.step === 2 || body.step === 3 ? body.step : 1;
        return sendJson(res, 200, await session.engine.stageHonestOrg(step), cookieHeaders);
      }
      if (method === "POST" && path === "/api/docs-pr/merge") {
        await readJsonBody(req, maxBodyBytes);
        const { session, cookieHeaders } = await resolveApiSession(req);
        return sendJson(res, 200, await session.engine.mergeDocsPr(), cookieHeaders);
      }
      if (method === "POST" && path === "/api/graph/action") {
        const raw = await readJsonBody(req, maxBodyBytes);
        const action = isPlainObject(raw) ? raw.action : undefined;
        if (
          typeof action !== "string" ||
          !(VALID_GRAPH_ACTIONS as readonly string[]).includes(action)
        ) {
          return sendJson(res, 400, { error: "invalid_graph_action" });
        }
        const { session, cookieHeaders } = await resolveApiSession(req);
        if (action === "reset") {
          sessions.clearScenarioState(session);
        }
        const snap = await session.graph.apply(action as GraphActionId);
        return sendJson(res, 200, snap, cookieHeaders);
      }
      if (method === "POST" && path === "/api/reset") {
        await readJsonBody(req, maxBodyBytes);
        const { session, cookieHeaders } = await resolveApiSession(req);
        await sessions.resetSession(session);
        return sendJson(res, 200, session.engine.publicState(), cookieHeaders);
      }
      if (method === "POST" && path === "/api/playground/exec-http") {
        const body = await readJsonBody(req, maxBodyBytes);
        if (!isPlainObject(body)) {
          return sendJson(res, 400, { error: "invalid_request_body" });
        }
        const { session, cookieHeaders } = await resolveApiSession(req);
        const result = await execPlaygroundHttp(session, body as ExecHttpInput);
        return sendJson(res, 200, result, cookieHeaders);
      }
      if (method === "POST" && path === "/api/playground/auto-loop") {
        const body = await readJsonBody(req, maxBodyBytes);
        if (!isPlainObject(body)) {
          return sendJson(res, 400, { error: "invalid_request_body" });
        }
        const { session, cookieHeaders } = await resolveApiSession(req);
        const result = await runPlaygroundAutoLoop(session, {
          scenarioId: body.scenarioId,
          mode: body.mode,
        });
        return sendJson(res, 200, result, cookieHeaders);
      }
      if (method === "POST" && path === "/api/playground/converge") {
        const body = await readJsonBody(req, maxBodyBytes);
        if (!isPlainObject(body)) {
          return sendJson(res, 400, { error: "invalid_request_body" });
        }
        const { session, cookieHeaders } = await resolveApiSession(req);
        const result = await convergePlaygroundScenario(session, body.scenarioId);
        return sendJson(res, 200, result, cookieHeaders);
      }

      return sendJson(res, 404, { error: "not_found" });
    } catch (e) {
      if (e instanceof BodyTooLargeError) {
        return sendJson(res, 413, { error: "payload_too_large", maxBytes: maxBodyBytes });
      }
      if (e instanceof PlaygroundValidationError) {
        return sendJson(res, 400, { error: e.code, message: e.message });
      }
      const msg = e instanceof Error ? e.message : "bad_request";
      return sendJson(res, 400, { error: msg });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => resolveListen());
  });
  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return {
    server,
    engine: defaultSession.engine,
    graph: defaultSession.graph,
    sessions,
    rateLimiter,
    host,
    port: boundPort,
    url: `http://${connectHost}:${boundPort}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
