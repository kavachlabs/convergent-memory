import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readUiFile } from "./static";

const dir = mkdtempSync(join(tmpdir(), "theater-ui-"));
const root = join(dir, "ui");
mkdirSync(join(root, "fonts"), { recursive: true });
writeFileSync(join(root, "index.css"), "a{}");
writeFileSync(join(root, "fonts", "x.woff2"), "w");
writeFileSync(join(root, "secret.js"), "no");
writeFileSync(join(root, ".hidden.css"), "no");
writeFileSync(join(dir, "outside.css"), "outside");
symlinkSync(join(dir, "outside.css"), join(root, "link.css"));

describe("readUiFile", () => {
  it("serves css and woff2 with content types", () => {
    expect(readUiFile(root, "/ui/index.css")?.type).toBe("text/css; charset=utf-8");
    expect(readUiFile(root, "/ui/fonts/x.woff2")?.type).toBe("font/woff2");
  });
  it("rejects traversal in every encoding", () => {
    for (const p of ["/ui/../outside.css", "/ui/%2e%2e/outside.css", "/ui/..%2foutside.css", "/ui/fonts/../../outside.css", "/ui/..\\outside.css", "/ui//etc/passwd", "/ui/%00.css", "/ui/%zz"]) {
      expect(readUiFile(root, p), p).toBeNull();
    }
  });
  it("rejects other extensions, dotfiles, directories, other prefixes and escaping symlinks", () => {
    for (const p of ["/ui/secret.js", "/ui/.hidden.css", "/ui/fonts", "/ui/", "/ui", "/other/index.css", "/ui/link.css", "/ui/missing.css"]) {
      expect(readUiFile(root, p), p).toBeNull();
    }
  });
});

describe("theater index.html", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");

  it("F13: contains zero external https?:// URLs and links local /ui/index.css", () => {
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).toContain('<link rel="stylesheet" href="/ui/index.css">');
  });

  it("F20/F3: uses --vault-border on .vault and .row.promoted, and var(--vault-ink-2) instead of #9aa0d0", () => {
    expect(html).not.toContain("#9aa0d0");
    expect(html).toMatch(/\.vault\s*\{[^}]*border:\s*1px solid var\(--vault-border\)/);
    expect(html).toMatch(/\.row\.promoted\s*\{[^}]*border:\s*1px solid var\(--vault-border\)/);
    expect(html).toContain("var(--vault-ink-2)");
  });
});
