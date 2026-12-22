/** Safe static file lookup for the theater's /ui/* route (shared stylesheet set and self-hosted fonts). */
import { readFileSync, realpathSync } from "node:fs";
import { resolve, sep, extname } from "node:path";

const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

export interface StaticFile {
  body: Buffer;
  type: string;
}

/**
 * Resolve a request pathname such as "/ui/fonts/x.woff2" to a file under `root`, or null.
 * Rejects: anything outside /ui/, encoded or literal "..", backslashes, NUL, dotfiles, other extensions,
 * and symlinks that resolve outside root. GET only; the caller maps null to 404.
 */
export function readUiFile(root: string, pathname: string): StaticFile | null {
  if (!pathname.startsWith("/ui/")) return null;
  let rel: string;
  try {
    rel = decodeURIComponent(pathname.slice("/ui/".length));
  } catch {
    return null;
  }
  if (rel === "" || rel.includes("\0") || rel.includes("\\") || rel.startsWith("/")) return null;
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.startsWith("."))) return null;
  const type = TYPES[extname(rel).toLowerCase()];
  if (!type) return null;
  try {
    const base = realpathSync(root);
    const full = realpathSync(resolve(base, rel));
    if (!full.startsWith(base + sep)) return null;
    return { body: readFileSync(full), type };
  } catch {
    return null;
  }
}
