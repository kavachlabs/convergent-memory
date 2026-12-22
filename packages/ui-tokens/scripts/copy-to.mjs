// Copies the stylesheet set (index.css, tokens.css, components.css, fonts.css, fonts/*.woff2 + licences) into a directory.
// Usage: node copy-to.mjs <destDir>   (consumers pass e.g. dist/ui)
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dest = process.argv[2];
if (!dest) throw new Error("usage: copy-to.mjs <destDir>");
rmSync(resolve(dest), { recursive: true, force: true });
mkdirSync(resolve(dest), { recursive: true });
for (const f of ["index.css", "tokens.css", "components.css", "fonts.css"]) cpSync(join(root, f), join(resolve(dest), f));
cpSync(join(root, "fonts"), join(resolve(dest), "fonts"), { recursive: true });
