import { createRequire } from "node:module";
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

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
const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(pkgRoot, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// Copy shared design system (CSS + WOFF2 fonts) -> dist/ui/
const ui = join(pkgRoot, "../ui-tokens");
mkdirSync(join(dist, "ui"), { recursive: true });
for (const f of ["index.css", "tokens.css", "components.css", "fonts.css"]) {
  copyFileSync(join(ui, f), join(dist, "ui", f));
}
cpSync(join(ui, "fonts"), join(dist, "ui/fonts"), { recursive: true });
cpSync(join(ui, "brand"), join(dist, "ui/brand"), { recursive: true });
copyFileSync(join(pkgRoot, "src/styles.css"), join(dist, "app.css"));

await esbuild.build({
  entryPoints: [join(pkgRoot, "src/cli.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  external: ["node:*"],
  outfile: join(dist, "cli.mjs"),
});

console.log("ph-demo built to", dist);
