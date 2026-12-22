import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadEsbuild() {
  let dir = pkgRoot;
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
const dist = join(pkgRoot, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// Strip tsx shebangs from source CLI entrypoints so the emitted bundles have a single clean `#!/usr/bin/env node` banner.
const stripShebangPlugin = {
  name: "strip-shebang",
  setup(build) {
    build.onLoad({ filter: /[/\\]src[/\\](?:cli|org-cli)\.ts$/ }, (args) => {
      const raw = readFileSync(args.path, "utf8");
      return {
        contents: raw.replace(/^#![^\r\n]*\r?\n/, ""),
        loader: "ts",
      };
    });
  },
};

const entries = [
  { in: join(pkgRoot, "src/cli.ts"), out: join(dist, "cli.mjs") },
  { in: join(pkgRoot, "src/org-cli.ts"), out: join(dist, "org-cli.mjs") },
];

for (const entry of entries) {
  await esbuild.build({
    entryPoints: [entry.in],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    external: ["node:*"],
    banner: { js: "#!/usr/bin/env node" },
    plugins: [stripShebangPlugin],
    outfile: entry.out,
  });
  chmodSync(entry.out, 0o755);
}

console.log("mcp-local built to", dist);
