import { describe, expect, it } from "vitest";
import { hashSections, normalizeSectionText, sectionHash, sectionHashFor, splitSections, type DomLike } from "./sectionHash";

// -- tiny DOM double -----------------------------------------------------------------------------
type Spec = string | { tag: string; attrs?: Record<string, string>; kids?: Spec[] };
function build(spec: Spec): DomLike {
  if (typeof spec === "string") return { nodeType: 3, nodeName: "#text", textContent: spec };
  const kids = (spec.kids ?? []).map(build);
  const attrs = spec.attrs ?? {};
  return {
    nodeType: 1,
    nodeName: spec.tag.toUpperCase(),
    childNodes: kids,
    getAttribute: (n) => attrs[n] ?? null,
    hasAttribute: (n) => n in attrs,
    get textContent() {
      return kids.map((k) => k.textContent ?? "").join("");
    },
  };
}
const el = (tag: string, kids: Spec[] = [], attrs?: Record<string, string>): Spec => ({ tag, kids, ...(attrs ? { attrs } : {}) });

describe("normalizeSectionText", () => {
  it("collapses whitespace and keeps heading text", () => {
    expect(normalizeSectionText("## Install\n\n  Run   `npm i`  \n")).toBe("Install Run npm i");
  });
  it("cosmetic edits do not change the hash", async () => {
    const base = await sectionHash("## Auth\n\nSend the **X-Idempotency-Key** header with every POST.\n\n- Use a uuid");
    const variants = [
      "## Auth\nSend the X-Idempotency-Key header with every POST.\n- Use a uuid",
      "Auth\n\n\nSend   the   __X-Idempotency-Key__   header with every POST.\n\n* Use a uuid\n\n\n",
      "<h2>Auth</h2><p>Send the <strong>X-Idempotency-Key</strong> header with every POST.</p><ul><li>Use a uuid</li></ul>",
      "## Auth\r\n\r\nSend the `X-Idempotency-Key` header with every POST.\r\n\r\n1. Use a uuid",
      "## Auth\n\nSend the X-Idempotency-Key header with every POST.\n\n- Use a uuid\n\nLast updated: March 3, 2026",
      "## Auth\n\nSend the [X-Idempotency-Key](/docs/headers#idem) header with every POST.\n- Use a uuid\nWas this page helpful?",
      "## Auth​\n\nSend the X-Idempotency-Key header with every POST. Use a uuid <!-- comment -->",
    ];
    for (const v of variants) expect(await sectionHash(v)).toBe(base);
  });
  it("timestamps and dates do not change the hash", async () => {
    const a = await sectionHash("Release notes\nPublished 2026-01-05T10:00:00Z. Rate limit is high. Fetched at 10:32 PM");
    const b = await sectionHash("Release notes\nPublished 2026-02-11T23:10:59Z. Rate limit is high. Fetched at 9:01 AM");
    expect(a).toBe(b);
  });
  it("substantive edits change the hash", async () => {
    const a = await sectionHash("## Auth\nSend the X-Idempotency-Key header.");
    expect(await sectionHash("## Auth\nSend the X-Request-Key header.")).not.toBe(a);
    expect(await sectionHash("## Authz\nSend the X-Idempotency-Key header.")).not.toBe(a);
    expect(await sectionHash("## Auth\nSend the X-Idempotency-Key header. Required.")).not.toBe(a);
  });
  it("is idempotent", () => {
    const once = normalizeSectionText("## A\n* **b** [c](http://x) <i>d</i> Jan 5, 2024");
    expect(normalizeSectionText(once)).toBe(once);
  });
  it("hash is 64 hex", async () => {
    expect(await sectionHash("x")).toMatch(/^[0-9a-f]{64}$/);
  });
});

const page = (extra: Spec[] = [], navText = "Home Docs Pricing") =>
  build(
    el("body", [
      el("nav", [navText]),
      el("div", ["Advert: buy now"], { class: "ad-slot" }),
      el("main", [
        el("h1", ["Quickstart"], { id: "quickstart" }),
        el("p", ["Install the SDK."]),
        el("h2", ["Authentication"], { id: "auth" }),
        el("p", ["Send ", el("code", ["X-Idempotency-Key"]), " with each POST."]),
        el("script", ["window.track()"]),
        el("h2", ["Pagination"], { id: "pag" }),
        el("p", ["Use cursors."]),
        ...extra,
      ]),
      el("footer", ["Copyright 2026"]),
    ]),
  );

describe("splitSections", () => {
  it("splits on headings and ignores nav, ads, scripts, footer", () => {
    const s = splitSections(page());
    expect(s.map((x) => x.heading)).toEqual(["Quickstart", "Authentication", "Pagination"]);
    expect(s.map((x) => x.level)).toEqual([1, 2, 2]);
    expect(s[1]!.id).toBe("auth");
    expect(s[1]!.text).toBe("Authentication Send X-Idempotency-Key with each POST.");
    expect(JSON.stringify(s)).not.toMatch(/Advert|Pricing|Copyright|track/);
  });
  it("section hashes are independent of nav changes and of other sections", async () => {
    const a = await hashSections(page());
    const b = await hashSections(page([], "Home Blog Changelog Status"));
    expect(a).toEqual(b);
    const edited = await hashSections(
      build(
        el("main", [
          el("h1", ["Quickstart"]),
          el("p", ["Install the SDK."]),
          el("h2", ["Authentication"]),
          el("p", ["Send X-Request-Key with each POST."]),
          el("h2", ["Pagination"]),
          el("p", ["Use cursors."]),
        ]),
      ),
    );
    expect(edited[0]!.section_hash).toBe(a[0]!.section_hash);
    expect(edited[1]!.section_hash).not.toBe(a[1]!.section_hash);
    expect(edited[2]!.section_hash).toBe(a[2]!.section_hash);
  });
  it("inline wrapping and extra whitespace nodes are cosmetic", async () => {
    const a = await hashSections(build(el("main", [el("h2", ["Auth"]), el("p", ["Send the header now."])])));
    const b = await hashSections(
      build(el("main", [el("h2", ["  Auth  "]), "\n   ", el("div", [el("p", ["Send the ", el("em", ["header"]), "   now."])])])),
    );
    expect(b[0]!.section_hash).toBe(a[0]!.section_hash);
  });
  it("keeps preamble text before the first heading", () => {
    const s = splitSections(build(el("main", [el("p", ["Intro text."]), el("h2", ["A"]), el("p", ["body"])])));
    expect(s[0]).toMatchObject({ heading: "", level: 0, text: "Intro text." });
  });
  it("drops empty sections", () => {
    const s = splitSections(build(el("main", [el("h2", ["A"]), el("h2", [""]), el("p", ["x"])])));
    expect(s.map((x) => x.heading)).toEqual(["A", ""]);
  });
  it("sectionHashFor finds by id or heading", async () => {
    const all = await hashSections(page());
    expect(await sectionHashFor(page(), { id: "auth" })).toBe(all[1]!.section_hash);
    expect(await sectionHashFor(page(), { heading: "pagination" })).toBeNull();
    expect(await sectionHashFor(page(), { heading: "Pagination" })).toBe(all[2]!.section_hash);
    expect(await sectionHashFor(page(), { id: "nope" })).toBeNull();
  });
});
