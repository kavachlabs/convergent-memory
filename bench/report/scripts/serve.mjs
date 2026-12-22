#!/usr/bin/env node
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIST_DIR = resolve(fileURLToPath(new URL("../dist", import.meta.url)));
const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const hostIdx = args.indexOf("--host");
const PORT = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : Number(process.env.PORT || 4176);
const HOST = hostIdx >= 0 && args[hostIdx + 1] ? args[hostIdx + 1] : process.env.HOST || "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const stripped = url.pathname.replace(/^\/benchmarks\/convergent-memory-bench(?=\/|$)/, "") || "/";
  let rel = stripped === "/" ? "/index.html" : stripped;
  if (rel.includes("..") || rel.includes("\0")) {
    res.writeHead(400);
    res.end("bad request");
    return;
  }
  const abs = join(DIST_DIR, rel);
  if (!abs.startsWith(DIST_DIR) || !existsSync(abs)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  const ext = extname(abs);
  res.writeHead(200, {
    "content-type": MIME[ext] || "application/octet-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(readFileSync(abs));
});

server.listen(PORT, HOST, () => {
  console.log(`Convergent Memory Bench Report listening on http://${HOST}:${PORT}/#report`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
