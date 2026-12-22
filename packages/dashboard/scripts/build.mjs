// Bundle src/main.ts with esbuild (from the pnpm store) into dist/. `--serve` also serves dist/ with esbuild's dev server.
import { createRequire } from "node:module";
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
function loadEsbuild() {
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
copyFileSync(join(root, "src/index.html"), join(dist, "index.html"));
copyFileSync(join(root, "src/styles.css"), join(dist, "styles.css"));
// Shared design system (css + fonts) -> dist/ui/ (link as ui/index.css).
const ui = join(root, "../ui-tokens");
mkdirSync(join(dist, "ui"), { recursive: true });
for (const f of ["index.css", "tokens.css", "components.css", "fonts.css"]) copyFileSync(join(ui, f), join(dist, "ui", f));
cpSync(join(ui, "fonts"), join(dist, "ui/fonts"), { recursive: true });
cpSync(join(ui, "brand"), join(dist, "ui/brand"), { recursive: true });
const options = { entryPoints: [join(root, "src/main.ts")], bundle: true, format: "esm", target: "es2022", outfile: join(dist, "main.js"), minify: true, sourcemap: true };
if (process.argv.includes("--serve")) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  const { port } = await ctx.serve({ servedir: dist, port: 8789 });
  console.log(`dashboard on http://localhost:${port}/?mock=1  (mock data) or ?gateway=http://localhost:8787`);
} else {
  await esbuild.build(options);
  console.log("dashboard built to", dist);
}
