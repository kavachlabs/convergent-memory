// Regenerates static/manifest.json host_permissions + content_scripts.matches from @cm/client-core's
// DEFAULT_ALLOWLIST (via src/core.ts manifestMatchPatterns). Run: pnpm --filter @cm/extension gen:manifest
// A unit test (controller.test.ts "manifest") fails whenever the checked-in manifest drifts.
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let esbuild;
for (const base of [root, resolve(root, "../server")]) {
  try {
    esbuild = await import(pathToFileURL(createRequire(resolve(base, "package.json")).resolve("esbuild")).href);
    break;
  } catch {}
}
if (!esbuild) throw new Error("esbuild not found");
const dir = await mkdtemp(join(tmpdir(), "cm-manifest-"));
const out = join(dir, "core.mjs");
await esbuild.build({ entryPoints: [resolve(root, "src/core.ts")], bundle: true, format: "esm", platform: "neutral", outfile: out, absWorkingDir: root, logLevel: "silent" });
const { manifestMatchPatterns } = await import(pathToFileURL(out).href);
await rm(dir, { recursive: true, force: true });
const path = resolve(root, "static/manifest.json");
const m = JSON.parse(await readFile(path, "utf8"));
const patterns = manifestMatchPatterns();
m.host_permissions = patterns;
m.content_scripts[0].matches = patterns;
await writeFile(path, JSON.stringify(m, null, 2) + "\n");
console.log(`manifest.json: ${patterns.length} match patterns`);
