/**
 * Tolerant HTML -> DomLike parser for environments without a DOM (workers, Node). It exists so a page
 * fetched as HTML text (dream worker re-checking a section) is split and hashed by EXACTLY the same code as
 * the live DOM in the extension (splitSections / hashSections over contentRoot). Text order and entity
 * decoding match what a browser's DOM exposes; tree-construction corner cases that only move whitespace
 * (implicit </p>, misnested inline tags) do not change a section_hash because section text is normalised.
 */

import { pageSections, type DomLike } from "./sectionHash";

const VOID = new Set(["AREA", "BASE", "BR", "COL", "EMBED", "HR", "IMG", "INPUT", "LINK", "META", "PARAM", "SOURCE", "TRACK", "WBR"]);
/** Elements whose content is raw text up to the matching close tag. */
const RAW_TEXT = new Set(["SCRIPT", "STYLE", "TEXTAREA", "TITLE", "XMP", "NOEMBED", "NOFRAMES", "IFRAME", "NOSCRIPT", "PLAINTEXT"]);
/** Starting one of these closes an open <p> (HTML "close a p element"). */
const CLOSES_P = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DETAILS", "DIV", "DL", "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER",
  "FORM", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "MAIN", "MENU", "NAV", "OL", "P", "PRE", "SECTION",
  "TABLE", "UL",
]);

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–",
  hellip: "…", copy: "©", reg: "®", trade: "™", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", bull: "•", middot: "·", rarr: "→", larr: "←",
  times: "×", deg: "°", laquo: "«", raquo: "»", shy: "­", zwj: "‍", zwnj: "‌",
};

const LEGACY_NO_SEMI = new Set(["amp", "lt", "gt", "quot", "nbsp", "copy", "reg", "shy", "deg", "times", "laquo", "raquo", "middot"]);

export function decodeEntities(s: string): string {
  return s.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});?/g, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "�";
      return String.fromCodePoint(cp);
    }
    const v = NAMED[e];
    if (v === undefined) return m;
    // Without ";" browsers only decode the legacy references.
    if (!m.endsWith(";") && !LEGACY_NO_SEMI.has(e)) return m;
    return v;
  });
}

class TextNode implements DomLike {
  readonly nodeType = 3;
  readonly nodeName = "#text";
  readonly childNodes = null;
  constructor(public textContent: string) {}
}

class ElementNode implements DomLike {
  readonly nodeType = 1;
  readonly childNodes: DomLike[] = [];
  constructor(
    readonly nodeName: string,
    private readonly attrs: Map<string, string>,
  ) {}
  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }
  get textContent(): string {
    let s = "";
    for (const c of this.childNodes) s += c.textContent ?? "";
    return s;
  }
}

function parseAttrs(src: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const name = m[1]!.toLowerCase();
    if (out.has(name)) continue;
    out.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return out;
}

/** Parse an HTML document or fragment. Returns a synthetic root element ("#DOCUMENT") holding the tree. */
export function parseHtml(html: string): DomLike {
  const root = new ElementNode("#DOCUMENT", new Map());
  const stack: ElementNode[] = [root];
  const top = () => stack[stack.length - 1]!;
  const closeTo = (name: string): boolean => {
    for (let i = stack.length - 1; i > 0; i--) {
      if (stack[i]!.nodeName === name) {
        stack.length = i;
        return true;
      }
    }
    return false;
  };
  const text = (t: string) => {
    if (t) top().childNodes.push(new TextNode(decodeEntities(t)));
  };
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      text(html.slice(i));
      break;
    }
    if (lt > i) text(html.slice(i, lt));
    i = lt;
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const end = html.indexOf(">", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const m = /^<(\/?)([A-Za-z][A-Za-z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(html.slice(i, i + 4096));
    if (!m) {
      // A stray "<" is text.
      text("<");
      i++;
      continue;
    }
    i += m[0].length;
    const closing = m[1] === "/";
    const name = m[2]!.toUpperCase();
    if (closing) {
      if (name === "P" && !stack.some((e) => e.nodeName === "P")) continue;
      closeTo(name);
      continue;
    }
    if (CLOSES_P.has(name)) {
      const pi = stack.map((e) => e.nodeName).lastIndexOf("P");
      if (pi > 0) stack.length = pi;
    }
    if (name === "LI") {
      for (let k = stack.length - 1; k > 0; k--) {
        const nm = stack[k]!.nodeName;
        if (nm === "LI") {
          stack.length = k;
          break;
        }
        if (nm === "UL" || nm === "OL") break;
      }
    }
    const el = new ElementNode(name, parseAttrs(m[3] ?? ""));
    top().childNodes.push(el);
    const selfClosing = /\/\s*$/.test(m[3] ?? "");
    if (VOID.has(name) || selfClosing) continue;
    if (RAW_TEXT.has(name)) {
      const re = new RegExp(`</${name}\\s*>`, "i");
      const rest = html.slice(i);
      const mm = re.exec(rest);
      const body = mm ? rest.slice(0, mm.index) : rest;
      if (body) el.childNodes.push(new TextNode(name === "TEXTAREA" || name === "TITLE" ? decodeEntities(body) : body));
      i += mm ? mm.index + mm[0].length : rest.length;
      continue;
    }
    stack.push(el);
  }
  return root;
}

/** Section hashes of an HTML page (fetched text): parseHtml + contentRoot + hashSections. */
export async function htmlSectionHashes(html: string): Promise<string[]> {
  return (await pageSections(parseHtml(html))).map((s) => s.section_hash);
}
