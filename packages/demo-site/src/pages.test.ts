import { describe, expect, it } from "vitest";
import { renderChangelog, renderQuickstart } from "./pages";

describe("pages", () => {
  it("stale quickstart shows v4 code, fixed shows v5", () => {
    expect(renderQuickstart("stale")).toContain("amount_cents: 1999");
    expect(renderQuickstart("stale")).not.toContain("X-Idempotency-Key");
    const fixed = renderQuickstart("fixed");
    expect(fixed).toContain("idempotencyKey");
    expect(fixed).not.toContain("amount_cents");
  });
  it("keeps the section ids and data-variant the content script relies on", () => {
    for (const v of ["stale", "fixed"] as const) {
      const h = renderQuickstart(v);
      for (const id of ["install", "authenticate", "create-a-charge"]) expect(h).toContain(`id="${id}"`);
      expect(h).toContain(`data-variant="${v}"`);
      for (const id of ["install", "authenticate", "create-a-charge"]) expect(h).toContain(`href="/quickstart#${id}"`);
    }
  });
  it("has a disabled decorative search box, a sidebar and copy-button mount points", () => {
    const h = renderQuickstart("stale");
    expect(h).toMatch(/<input class="search"[^>]* disabled>/);
    expect(h).toContain('<nav class="side"');
    expect(h).toContain('class="code"');
    expect(h).toContain("navigator.clipboard");
    expect(h).not.toMatch(/https?:\/\/(?!demo\.rooms\.local|api\.demo\.rooms\.local)/);
  });
  it("sidebar, ribbon and chrome sit outside <main> so section text is unchanged", () => {
    const h = renderQuickstart("fixed");
    const main = h.slice(h.indexOf("<main>"), h.indexOf("</main>"));
    expect(main).not.toContain("ribbon");
    expect(main).not.toContain("<nav");
    expect(main).not.toContain("<button");
  });
  it("shows the presenter ribbon only on the fixed page", () => {
    expect(renderQuickstart("fixed")).toContain('class="ribbon fixed"');
    expect(renderQuickstart("stale")).not.toContain('class="ribbon');
    expect(renderChangelog()).not.toContain('class="ribbon');
  });
  it("escapes code samples", () => {
    expect(renderQuickstart("stale")).not.toContain("<Acme");
  });
  it("changelog has #v5 anchor", () => {
    expect(renderChangelog()).toContain('id="v5"');
  });
});
