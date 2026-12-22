import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { SANDBOX_RUNNER_RE } from "@cm/shared";
import { executeSandboxProbe, type ProbeResponse } from "./probes";
import { validateProbeRequest } from "./validate";

export const DEFAULT_PORT = 8795;
export const DEFAULT_RUNNER_ID = "cm-sandbox-runner-v1";
export const MAX_REQUEST_BYTES = 64 * 1024;
export const DEFAULT_MAX_CACHE_ENTRIES = 10_000;

export interface SandboxServerConfig {
  token?: string;
  runnerId?: string;
  timeoutMs?: number;
  fixturesDir?: string;
  maxCacheEntries?: number;
  maxRequestBytes?: number;
  /** Optional probe executor override for tests. */
  runProbe?: typeof executeSandboxProbe;
}

function sha256Bytes(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time bearer comparison without leaking expected token length. */
export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !expectedToken) return false;
  if (authHeader.length < 8 || authHeader.slice(0, 7).toLowerCase() !== "bearer ") return false;
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;
  return timingSafeEqual(sha256Bytes(provided), sha256Bytes(expectedToken));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
  });
  res.end(payload);
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("payload too large");
  }
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface SandboxServerHandle {
  server: Server;
  cache: Map<string, ProbeResponse>;
  listen(port?: number, host?: string): Promise<{ port: number; host: string; url: string }>;
  close(): Promise<void>;
}

/**
 * Create the isolated HTTP sandbox runner service implementing GET /healthz and POST /probe.
 * Fails closed with HTTP 503 if SANDBOX_TOKEN is unset or empty.
 */
export function createSandboxServer(config: SandboxServerConfig = {}): SandboxServerHandle {
  const runnerId = config.runnerId ?? DEFAULT_RUNNER_ID;
  if (!SANDBOX_RUNNER_RE.test(runnerId)) {
    throw new Error(`Invalid runnerId: ${runnerId}`);
  }
  const maxCacheEntries = config.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  const maxRequestBytes = config.maxRequestBytes ?? MAX_REQUEST_BYTES;
  const runProbeFn = config.runProbe ?? executeSandboxProbe;
  const cache = new Map<string, ProbeResponse>();
  const inflight = new Map<string, Promise<ProbeResponse>>();

  function getCached(probeId: string): ProbeResponse | undefined {
    const hit = cache.get(probeId);
    if (!hit) return undefined;
    cache.delete(probeId);
    cache.set(probeId, hit);
    return hit;
  }

  function setCached(probeId: string, verdict: ProbeResponse): void {
    if (maxCacheEntries <= 0) return;
    if (cache.has(probeId)) cache.delete(probeId);
    while (cache.size >= maxCacheEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(probeId, verdict);
  }

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const expectedToken = config.token?.trim() ? config.token : undefined;

      if (pathname === "/healthz") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        if (!expectedToken) {
          sendJson(res, 503, { ok: false, error: "sandbox_unconfigured" });
          return;
        }
        sendJson(res, 200, { ok: true, runner: runnerId, cached: cache.size });
        return;
      }

      if (pathname === "/probe") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        if (!expectedToken) {
          sendJson(res, 503, { error: "sandbox_unconfigured" });
          return;
        }
        if (!verifyBearerToken(req.headers.authorization, expectedToken)) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }

        let raw: string;
        try {
          raw = await readBody(req, maxRequestBytes);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: "payload_too_large" });
            return;
          }
          throw err;
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(raw);
        } catch {
          sendJson(res, 400, { error: "bad_json", message: "invalid JSON body" });
          return;
        }

        const validated = validateProbeRequest(parsedJson);
        if (!validated.ok) {
          sendJson(res, 400, {
            error: validated.error.code,
            path: validated.error.path,
            message: validated.error.message,
          });
          return;
        }

        const probeReq = validated.value.request;
        const cached = getCached(probeReq.probe_id);
        if (cached) {
          sendJson(res, 200, { ...cached, cached: true });
          return;
        }

        let pending = inflight.get(probeReq.probe_id);
        if (!pending) {
          pending = runProbeFn(probeReq, {
            runnerId,
            timeoutMs: config.timeoutMs,
            fixturesDir: config.fixturesDir,
          }).finally(() => {
            inflight.delete(probeReq.probe_id);
          });
          inflight.set(probeReq.probe_id, pending);
        }

        const verdict = await pending;
        setCached(probeReq.probe_id, verdict);
        sendJson(res, 200, { ...verdict, cached: false });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
      }
    }
  });

  return {
    server,
    cache,
    listen(port = DEFAULT_PORT, host = "0.0.0.0") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : port;
          const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
          resolve({ port: actualPort, host, url: `http://${connectHost}:${actualPort}` });
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
