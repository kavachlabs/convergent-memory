#!/usr/bin/env bash
# Assert both bundles are deployable to both targets (spec section 9):
#   rooms  (packages/server): main = dist/gateway.js
#   dream  (packages/dream):  main = dist/dream.js, workers_dev = false
# For each: wrangler.jsonc declares no KV namespaces and no Queues (a cluster refuses to start with them),
# no_bundle is true (the workerd image has no esbuild), and main exists after the build.
# Usage: deploy/check-bundle.sh [--build]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "${1:-}" == "--build" ]]; then
  (cd "$ROOT" && pnpm --filter @cm/server build && pnpm --filter @cm/dream build)
fi

node - "$ROOT" <<'JS'
const fs = require("fs"), path = require("path");
const root = process.argv[2];
// JSONC -> JSON, string-aware: strips // and /* */ comments and trailing commas.
function strip(src) {
  let out = "", i = 0, inStr = false;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (inStr) { out += c; if (c === "\\") { out += n; i += 2; continue; } if (c === '"') inStr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++; i += 2; continue; }
    out += c; i++;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}
const bundles = [
  { name: "rooms", dir: "packages/server", main: "dist/gateway.js", build: "pnpm --filter @cm/server build" },
  { name: "dream", dir: "packages/dream", main: "dist/dream.js", build: "pnpm --filter @cm/dream build", workersDevOff: true },
];
let failed = false;
for (const b of bundles) {
  const dir = path.join(root, b.dir);
  const errs = [];
  const cfg = JSON.parse(strip(fs.readFileSync(path.join(dir, "wrangler.jsonc"), "utf8")));
  const forbidden = ["kv_namespaces", "queues"];
  const scan = (o, where) => {
    for (const k of forbidden) if (o && k in o) errs.push(`${where}${k} is declared (a workerd cluster refuses to start with KV or Queues)`);
  };
  scan(cfg, "");
  for (const [env, e] of Object.entries(cfg.env ?? {})) scan(e, `env.${env}.`);
  if (cfg.no_bundle !== true) errs.push("no_bundle must be true (the workerd image has no esbuild)");
  if (cfg.main !== b.main) errs.push(`main must be ${b.main}, got ${cfg.main}`);
  if (b.workersDevOff && cfg.workers_dev !== false) errs.push("workers_dev must be false (never on a public workers.dev URL)");
  const file = path.join(dir, b.main);
  if (!fs.existsSync(file)) errs.push(`${b.main} does not exist (run: ${b.build})`);
  else if (fs.statSync(file).size === 0) errs.push(`${b.main} is empty`);
  if (errs.length) { failed = true; for (const e of errs) console.error(`FAIL  ${b.name}: ${e}`); continue; }
  console.log(`ok    ${b.name}: wrangler.jsonc no KV, no Queues, no_bundle=true, main=${b.main}${b.workersDevOff ? ", workers_dev=false" : ""}`);
  console.log(`ok    ${b.name}: ${b.main} present (${fs.statSync(file).size} bytes)`);
}
process.exit(failed ? 1 : 0);
JS
