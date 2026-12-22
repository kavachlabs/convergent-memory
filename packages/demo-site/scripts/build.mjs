// Build the static site into dist/. Uses esbuild from the pnpm store (no extra dependency).
import { createRequire } from "node:module";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function loadEsbuild() {
  let dir = root;
  for (;;) {
    for (const rel of ["node_modules/esbuild", "node_modules/.pnpm/node_modules/esbuild"]) {
      const p = join(dir, rel);
      if (existsSync(p)) return createRequire(join(p, "x.js"))(p);
    }
    const up = dirname(dir);
    if (up === dir) throw new Error("esbuild not found in any parent node_modules");
    dir = up;
  }
}

const esbuild = loadEsbuild();
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// Mock API as a Worker module.
await esbuild.build({ entryPoints: [join(root, "src/api.ts")], bundle: true, format: "esm", platform: "neutral", outfile: join(dist, "worker.js") });

// Pages are rendered by bundling src/pages.ts for node and importing it.
const tmp = join(dist, ".pages.mjs");
await esbuild.build({ entryPoints: [join(root, "src/pages.ts")], bundle: true, format: "esm", platform: "node", outfile: tmp });
const pages = await import(pathToFileURL(tmp).href);
rmSync(tmp);

const out = (path, html) => {
  const dir = join(dist, path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), html);
};
out("quickstart", pages.renderQuickstart("stale"));
out("quickstart/fixed", pages.renderQuickstart("fixed"));
out("changelog", pages.renderChangelog());
writeFileSync(join(dist, "index.html"), `<!doctype html><meta http-equiv="refresh" content="0;url=/quickstart"><a href="/quickstart">Quickstart</a>`);
console.log("demo-site built to", dist);
