import { describe, expect, it } from "vitest";
import { decodeEntities, htmlSectionHashes, parseHtml } from "./html";
import { contentRoot, hashSections, sectionHash, splitSections } from "./sectionHash";

const PAGE = `<!doctype html><html><head><title>T</title><script>var x="<h2>no</h2>";</script></head>
<body><nav><a href="/">Home</a></nav>
<header><h1>Site</h1></header>
<main id="m">
  <p>Intro &amp; overview<p>Second para
  <h2 id="auth">Authentication</h2>
  <p>Send the <code>Authorization</code> header.&nbsp;Last updated 2026-01-02</p>
  <ul><li>one<li>two</ul>
  <form><input value="secret-typed-value"><textarea>my private draft</textarea></form>
  <div contenteditable="true">user notes</div>
  <h2>Charges</h2><p>POST /v2/charge needs X-Idempotency-Key.</p>
</main><footer>(c) 2026</footer></body></html>`;

describe("parseHtml", () => {
  it("decodes entities like a browser", () => {
    expect(decodeEntities("a &amp; b &lt;c&gt; &#39;q&#x27; &nbsp;x &bogus; &amp")).toBe("a & b <c> 'q'  x &bogus; &");
  });

  it("finds the content root and splits sections, skipping chrome and user-editable content", () => {
    const root = contentRoot(parseHtml(PAGE));
    expect(root.nodeName).toBe("MAIN");
    const secs = splitSections(root);
    expect(secs.map((s) => s.heading)).toEqual(["", "Authentication", "Charges"]);
    expect(secs[1]!.id).toBe("auth");
    const all = secs.map((s) => s.text).join(" | ");
    expect(all).toContain("Intro & overview Second para");
    expect(all).not.toMatch(/secret-typed-value|private draft|user notes|no<\/h2>|Home|Site/);
    expect(all).not.toContain("2026-01-02");
  });

  it("hash of a section equals sectionHash of its text, and cosmetic changes do not move it", async () => {
    const hashes = await htmlSectionHashes(PAGE);
    expect(hashes).toHaveLength(3);
    expect(hashes[2]).toBe(await sectionHash("Charges POST /v2/charge needs X-Idempotency-Key."));
    const cosmetic = PAGE.replace("2026-01-02", "2026-03-04").replace("<nav>", "<nav><a>New</a>").replace("<p>POST", "<p class='x'>  POST");
    expect(await htmlSectionHashes(cosmetic)).toEqual(hashes);
    const changed = PAGE.replace("needs X-Idempotency-Key", "needs Idempotency-Key");
    const h2 = await htmlSectionHashes(changed);
    expect(h2.slice(0, 2)).toEqual(hashes.slice(0, 2));
    expect(h2[2]).not.toBe(hashes[2]);
  });

  it("falls back to body, tolerates garbage", async () => {
    expect(contentRoot(parseHtml("<body><h2>A</h2>x</body>")).nodeName).toBe("BODY");
    expect((await hashSections(parseHtml("<<<>>> < p>"))).length).toBeGreaterThanOrEqual(0);
    expect(contentRoot(parseHtml("<div role=main><h3>Z</h3></div>")).nodeName).toBe("DIV");
  });
});
