// Dev server: static dist/ plus the mock API (POST /v2/charge) on one port. Usage: pnpm dev [port]
// `?docs=fixed` on /quickstart serves the fixed variant. Run `pnpm build` first.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");
const { handle } = await import(pathToFileURL(join(dist, "worker.js")).href);
const port = Number(process.argv[2] ?? process.env.PORT ?? 8788);

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${port}`);
  if (url.pathname.startsWith("/v2/")) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const r = await handle(new Request(url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks) }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  let p = url.pathname.replace(/\/+$/, "") || "/";
  if (p === "/quickstart" && url.searchParams.get("docs") === "fixed") p = "/quickstart/fixed";
  if (p.includes("..")) { res.writeHead(400).end(); return; }
  try {
    const body = await readFile(join(dist, p, "index.html"));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(port, () => console.log(`demo-site on http://localhost:${port}  (/quickstart, /quickstart/fixed, /changelog, POST /v2/charge)`));
