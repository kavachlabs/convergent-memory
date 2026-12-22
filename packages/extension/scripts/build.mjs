// Bundles each entry with esbuild into dist/ and copies static files. Run: pnpm --filter @cm/extension build
import { cp, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(root, "dist");

async function loadEsbuild() {
  // Prefer our own devDependency; fall back to the one installed for @cm/server.
  for (const base of [root, resolve(root, "../server")]) {
    try {
      const req = createRequire(resolve(base, "package.json"));
      return await import(pathToFileURL(req.resolve("esbuild")).href);
    } catch {}
  }
  throw new Error("esbuild not found (add it as a devDependency of @cm/extension)");
}

const esbuild = await loadEsbuild();
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const common = { bundle: true, target: "chrome116", sourcemap: false, minify: false, logLevel: "info", outdir: dist };
// Service worker is a module (manifest type: module); the rest run as classic scripts.
await esbuild.build({ ...common, entryPoints: { background: "src/background.ts" }, format: "esm", absWorkingDir: root });
await esbuild.build({
  ...common,
  entryPoints: { content: "src/content.ts", panel: "src/panel/panel.ts", options: "src/options.ts" },
  format: "iife",
  absWorkingDir: root,
});
await cp(resolve(root, "static"), dist, { recursive: true });
// Shared design system (css + fonts) -> dist/ui/ (link as ui/index.css).
await cp(resolve(root, "../ui-tokens/index.css"), resolve(dist, "ui/index.css"));
for (const f of ["tokens.css", "components.css", "fonts.css"]) await cp(resolve(root, "../ui-tokens", f), resolve(dist, "ui", f));
await cp(resolve(root, "../ui-tokens/fonts"), resolve(dist, "ui/fonts"), { recursive: true });
console.log("built", dist);
