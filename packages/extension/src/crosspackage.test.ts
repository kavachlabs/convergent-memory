// @vitest-environment happy-dom
/**
 * Cross-package contract (T10): one definition of section_hash and error_sig.
 *  - section_hash: the extension (live DOM, content.ts), the dream worker (fetched HTML, retire job) and
 *    @cm/client-core produce identical hashes for the same page.
 *  - error_sig: the local MCP server (mcp-local core) and @cm/client-core produce the same error_sig for the
 *    same raw error; the remote MCP never sees raw errors.
 */
import { htmlSectionHashes, normalizeError, roomForUrl, sectionHash } from "@cm/client-core";
import { ORIGIN, renderChangelog, renderQuickstart } from "@cm/demo-site";
import { describe, expect, it } from "vitest";
import { defaultPageHashes } from "../../dream/src/jobs/retire";
import { createCore } from "../../mcp-local/src/core";
import { pageSections } from "./content";
import { roomIdForUrl } from "./core";

async function extensionHashes(html: string): Promise<string[]> {
  document.open();
  document.write(html);
  document.close();
  const { sections } = pageSections(document);
  return Promise.all(sections.map((s) => sectionHash(s.text)));
}

const PAGES: Record<string, string> = {
  "quickstart (stale)": renderQuickstart("stale"),
  "quickstart (fixed)": renderQuickstart("fixed"),
  changelog: renderChangelog(),
  "hand-written": `<!doctype html><html><body><nav>Docs | API</nav><article>
    <h1>Payments</h1><p>Intro text with <a href="/x">a link</a> &amp; an entity.</p>
    <h2 id="idem">Idempotency</h2><p>Send <code>X-Idempotency-Key</code> on POST /v2/charge.</p>
    <ul><li>Retry safe<li>Keys expire after 24h</ul><p>Last updated: 2026-11-30</p>
    <form><input value="typed-by-user"></form><div contenteditable>scratch</div>
    <h3>Errors</h3><pre>HTTP 400 missing_header</pre></article><footer>(c)</footer></body></html>`,
};

describe("section_hash is identical in extension, dream and client-core", () => {
  for (const [name, html] of Object.entries(PAGES)) {
    it(name, async () => {
      const core = await htmlSectionHashes(html);
      const dream = await defaultPageHashes(html);
      const ext = await extensionHashes(html);
      expect(core.length).toBeGreaterThan(0);
      expect(dream).toEqual(core);
      expect(ext).toEqual(core);
    });
  }

  it("the stale and fixed quickstart differ only in the changed section", async () => {
    const a = await htmlSectionHashes(PAGES["quickstart (stale)"]!);
    const b = await htmlSectionHashes(PAGES["quickstart (fixed)"]!);
    expect(a.length).toBe(b.length);
    const differing = a.filter((h, i) => h !== b[i]).length;
    expect(differing).toBeGreaterThanOrEqual(1);
    expect(differing).toBeLessThan(a.length);
  });

  it("room ids agree (extension seam == client-core) for the demo origin", () => {
    const url = `${ORIGIN}/quickstart?utm=x#frag`;
    expect(roomIdForUrl(url)).toBe(roomForUrl(url));
    expect(roomIdForUrl(url)).toBe("web:demo.rooms.local/quickstart");
  });
});

describe("error_sig is identical in mcp-local and client-core", () => {
  const RAW = [
    "HTTP 400 missing_header idempotency-key at /Users/alice/app/src/pay.ts:12:5 token=sk_live_51HxQ",
    `TypeError: Cannot read properties of undefined (reading 'charges')
    at Object.<anonymous> (/home/bob/proj/index.js:3:15)
    at Module._compile (node:internal/modules/cjs/loader:1256:14)`,
    "Error: connect ECONNREFUSED 10.0.0.5:5432 for user carol@example.com",
  ];
  for (const raw of RAW) {
    it(raw.slice(0, 40), async () => {
      const mcp = await createCore().normaliseError(raw);
      const cc = await normalizeError(raw);
      expect(mcp).toEqual({ error_norm: cc.error_norm, error_sig: cc.error_sig });
    });
  }
});
