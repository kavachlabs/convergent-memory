/**
 * section_hash (spec section 4): SHA-256 of a section's normalised text. Headings are kept; whitespace is
 * collapsed; markup, timestamps, navigation and ads are removed, so cosmetic edits do not change the hash.
 * The DOM helper takes a minimal DOM-like interface so it runs against real DOM, jsdom or a test double.
 */

import { sha256Hex } from "@cm/shared";

// ---------------------------------------------------------------------------------------------
// Text normalisation
// ---------------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

const TIMESTAMP_RES: readonly RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g,
  /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b/gi,
  /\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?(?:,?\s+\d{4})?\b/gi,
  /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g,
  /\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:[ap]m)?\b/gi,
];

/** Whole lines that are page chrome, not content. */
const BOILERPLATE_LINE_RES: readonly RegExp[] = [
  /^\s*(?:last\s+(?:updated|modified|edited|reviewed)\b.*|(?:updated|published|posted|edited)\s*(?:on|at|:)\s*.*)$/gim,
  /^\s*skip to (?:main )?content\s*$/gim,
  /^\s*(?:edit (?:this page|on github)|suggest edits?|report an issue|copy page|copy|share|print|on this page|table of contents)\s*$/gim,
  /^\s*was this page helpful\??.*$/gim,
  /^\s*(?:previous|next)(?:\s+page)?\s*[»«→←]?\s*$/gim,
  /^\s*(?:sponsored|advertisement|ads? by .*|we use cookies.*|accept (?:all )?cookies)\s*$/gim,
  /^\s*(?:yes|no)\s*$/gim,
];

/**
 * Normalise section text. Accepts plain text, markdown or HTML-ish text.
 * Idempotent: normalising an already-normalised string returns it unchanged.
 */
export function normalizeSectionText(input: string): string {
  let t = input.normalize("NFKC");
  t = t.replace(/\r\n?/g, "\n");
  // HTML: drop whole non-content elements, then tags, then decode a few entities.
  t = t.replace(/<(script|style|noscript|nav|aside|footer|template|svg|iframe)\b[\s\S]*?<\/\1\s*>/gi, " ");
  t = t.replace(/<!--[\s\S]*?-->/g, " ");
  t = t.replace(/<\/?[a-zA-Z][^>]*>/g, " ");
  t = t.replace(/&(#?\w+);/g, (m, e: string) => ENTITIES[e.toLowerCase()] ?? m);
  // Boilerplate lines (before whitespace collapse so line anchors work).
  for (const re of BOILERPLATE_LINE_RES) t = t.replace(re, " ");
  // Markdown markup: images, links, emphasis, inline code, heading markers, rules, list bullets, blockquotes.
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  t = t.replace(/^\s*(?:[-*_=]{3,})\s*$/gm, " ");
  t = t.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, "");
  t = t.replace(/^\s*>+\s?/gm, "");
  t = t.replace(/(\*\*|__|~~|\*|`)/g, "");
  // Zero-width and control characters.
  t = t.replace(/[\u200b-\u200f\u2028\u2029\u2060\ufeff\u00ad]/g, "");
  for (const re of TIMESTAMP_RES) t = t.replace(re, " ");
  return t.replace(/\s+/g, " ").trim();
}

/** SHA-256 hex of the normalised section text. */
export function sectionHash(text: string): Promise<string> {
  return sha256Hex(normalizeSectionText(text));
}

// ---------------------------------------------------------------------------------------------
// DOM splitting
// ---------------------------------------------------------------------------------------------

/** The subset of the DOM the splitter needs. Real `Node`s satisfy it. */
export interface DomLike {
  /** 1 = element, 3 = text. */
  nodeType: number;
  nodeName: string;
  textContent?: string | null;
  childNodes?: ArrayLike<DomLike> | null;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
}

export interface Section {
  /** The heading node that starts the section; null for the preamble (content before the first heading). */
  anchor?: DomLike | null;
  /** Heading text ("" for content before the first heading). */
  heading: string;
  /** 0 for the preamble, otherwise 1..6. */
  level: number;
  /** Heading element id, if any (anchor). */
  id: string | null;
  /** Normalised text including the heading. */
  text: string;
}

export interface HashedSection extends Omit<Section, "text" | "anchor"> {
  section_hash: string;
}

const HEADING_RE = /^H([1-6])$/i;
const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "NAV", "ASIDE", "FOOTER", "TEMPLATE", "SVG", "IFRAME", "FORM",
  "BUTTON", "SELECT", "OPTION", "INPUT", "TEXTAREA", "HEAD", "DIALOG", "CANVAS", "AUDIO", "VIDEO", "TITLE",
]);
const BLOCK_TAGS = new Set([
  "P", "DIV", "LI", "UL", "OL", "PRE", "BLOCKQUOTE", "TABLE", "TR", "TD", "TH", "SECTION", "ARTICLE", "MAIN",
  "BR", "HR", "DL", "DT", "DD", "FIGURE", "FIGCAPTION", "DETAILS", "SUMMARY", "H1", "H2", "H3", "H4", "H5", "H6",
]);
const AD_ATTR_RE = /(?:^|[\s_-])(?:ad|ads|advert|adverts|advertisement|sponsor|sponsored|cookie|cookies|consent|banner|toc|breadcrumb|breadcrumbs|sidebar|pagination|feedback|newsletter)(?:$|[\s_-])/i;

function attr(n: DomLike, name: string): string {
  return (typeof n.getAttribute === "function" ? n.getAttribute(name) : null) ?? "";
}

function isSkipped(n: DomLike): boolean {
  const tag = n.nodeName.toUpperCase();
  if (SKIP_TAGS.has(tag)) return true;
  if (attr(n, "aria-hidden") === "true" || (typeof n.hasAttribute === "function" && n.hasAttribute("hidden"))) return true;
  // Never read user-editable regions (privacy): contenteditable="" / "true" / "plaintext-only".
  const ce = typeof n.getAttribute === "function" ? n.getAttribute("contenteditable") : null;
  if (ce !== null && ce.toLowerCase() !== "false") return true;
  const role = attr(n, "role").toLowerCase();
  if (role === "navigation" || role === "banner" || role === "contentinfo" || role === "complementary" || role === "search") return true;
  if (AD_ATTR_RE.test(attr(n, "class")) || AD_ATTR_RE.test(attr(n, "id")) || attr(n, "data-ad") !== "") return true;
  return false;
}

/**
 * Split a document (or any root element) into sections at headings h1..h6, in document order.
 * Navigation, ads, scripts, forms, hidden elements and similar chrome are ignored. Sections with no
 * text are dropped. Section text is normalised with normalizeSectionText.
 */
export function splitSections(root: DomLike): Section[] {
  interface Acc {
    anchor: DomLike | null;
    heading: string;
    level: number;
    id: string | null;
    parts: string[];
  }
  const sections: Acc[] = [{ anchor: null, heading: "", level: 0, id: null, parts: [] }];
  let cur = sections[0]!;

  const textOf = (n: DomLike): string => {
    if (n.nodeType === 3) return n.textContent ?? "";
    if (n.nodeType !== 1) return "";
    if (isSkipped(n)) return "";
    const kids = n.childNodes;
    if (!kids || kids.length === 0) return BLOCK_TAGS.has(n.nodeName.toUpperCase()) ? " " : (n.textContent ?? "");
    let s = "";
    for (let i = 0; i < kids.length; i++) s += textOf(kids[i]!);
    return BLOCK_TAGS.has(n.nodeName.toUpperCase()) ? ` ${s} ` : s;
  };

  const walk = (n: DomLike): void => {
    if (n.nodeType === 3) {
      cur.parts.push(n.textContent ?? "");
      return;
    }
    if (n.nodeType !== 1 || isSkipped(n)) return;
    const m = HEADING_RE.exec(n.nodeName);
    if (m) {
      const heading = textOf(n).replace(/\s+/g, " ").trim();
      cur = { anchor: n, heading, level: Number(m[1]), id: attr(n, "id") || null, parts: [] };
      sections.push(cur);
      return;
    }
    const kids = n.childNodes;
    const block = BLOCK_TAGS.has(n.nodeName.toUpperCase());
    // Block boundaries become line breaks so line-anchored boilerplate ("Last updated ...") is dropped
    // from DOM text exactly as from markdown/plain text.
    if (block) cur.parts.push("\n");
    if (kids && kids.length > 0) for (let i = 0; i < kids.length; i++) walk(kids[i]!);
    else if (n.nodeType === 1 && n.textContent) cur.parts.push(n.textContent);
    if (block) cur.parts.push("\n");
  };
  walk(root);

  const out: Section[] = [];
  for (const s of sections) {
    const body = normalizeSectionText(s.parts.join(""));
    const head = normalizeSectionText(s.heading);
    const text = normalizeSectionText(`${head} ${body}`);
    if (text === "") continue;
    out.push({ anchor: s.anchor, heading: s.heading, level: s.level, id: s.id, text });
  }
  return out;
}

/** Split and hash every section. */
export async function hashSections(root: DomLike): Promise<HashedSection[]> {
  const secs = splitSections(root);
  return Promise.all(
    secs.map(async (s) => ({ heading: s.heading, level: s.level, id: s.id, section_hash: await sha256Hex(s.text) })),
  );
}

/** Hash of the section whose heading anchor id or text matches; null if none. */
export async function sectionHashFor(root: DomLike, match: { id?: string; heading?: string }): Promise<string | null> {
  const secs = splitSections(root);
  const want = match.heading === undefined ? undefined : normalizeSectionText(match.heading);
  for (const s of secs) {
    if ((match.id !== undefined && s.id === match.id) || (want !== undefined && normalizeSectionText(s.heading) === want)) {
      return sha256Hex(s.text);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Page-level helpers (one definition of "a page's sections" for every client)
// ---------------------------------------------------------------------------------------------

function isMainLike(n: DomLike): boolean {
  const tag = n.nodeName.toUpperCase();
  return tag === "MAIN" || tag === "ARTICLE" || attr(n, "role").toLowerCase() === "main";
}

/**
 * The content root of a page: the first element in document order that is <main>, <article> or
 * [role=main] (same as `querySelector("main, article, [role=main]")`), else <body>, else `root` itself.
 * Every client splits this root, so the extension (live DOM) and the dream worker (fetched HTML via
 * parseHtml) agree on section boundaries and hashes.
 */
export function contentRoot(root: DomLike): DomLike {
  let body: DomLike | null = null;
  const stack: DomLike[] = [root];
  // Iterative pre-order DFS.
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.nodeType !== 1 && n.nodeType !== 9) continue;
    if (n.nodeType === 1) {
      if (isMainLike(n)) return n;
      if (body === null && n.nodeName.toUpperCase() === "BODY") body = n;
    }
    const kids = n.childNodes;
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return body ?? root;
}

/** Section hashes of a whole page given as a DOM-like root (document, documentElement, or parsed HTML). */
export function pageSections(root: DomLike): Promise<HashedSection[]> {
  return hashSections(contentRoot(root));
}
