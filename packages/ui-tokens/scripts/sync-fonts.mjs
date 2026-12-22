// Copies the Latin WOFF2 subsets and OFL licences from the @fontsource devDependencies into ./fonts.
// Run: pnpm --filter @cm/ui-tokens sync-fonts   (the copied files are committed; builds never need this).
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "fonts");
mkdirSync(out, { recursive: true });

const faces = {
  gloock: [400],
  "hanken-grotesk": [400, 500, 600, 700],
  "ibm-plex-mono": [400, 500],
};
for (const [name, weights] of Object.entries(faces)) {
  const pkg = join(root, "node_modules/@fontsource", name);
  if (!existsSync(pkg)) throw new Error(`@fontsource/${name} is not installed: run pnpm install`);
  for (const w of weights) copyFileSync(join(pkg, "files", `${name}-latin-${w}-normal.woff2`), join(out, `${name}-latin-${w}.woff2`));
  copyFileSync(join(pkg, "LICENSE"), join(out, `LICENSE-${name}.txt`));
}
console.log("fonts synced to", out);
