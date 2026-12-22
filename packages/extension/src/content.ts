/**
 * Content script (allowlisted docs origins only). Splits the page into heading-delimited sections with
 * @cm/client-core, hashes the sections currently in the viewport and reports only the hashes.
 * It never reads input/textarea/select values or contenteditable content; page text never leaves the tab.
 */

import { contentRoot, sectionHash, splitSections, type DomLike, type Section } from "@cm/client-core";
import type { PageReport } from "./protocol";

/**
 * Sections of the live page, split by @cm/client-core (the same splitter the dream worker runs on fetched
 * HTML): content root = main/article/[role=main] else body, headings h1..h6, chrome, forms and
 * contenteditable regions skipped.
 */
export function pageSections(doc: Document): { root: Element; sections: Section[] } {
  const root = contentRoot(doc.documentElement as unknown as DomLike) as unknown as Element;
  return { root, sections: splitSections(root as unknown as DomLike) };
}

/** Indexes of sections that intersect the viewport: [anchor top, next anchor top). */
export function visibleSections(root: Element, sections: readonly Section[], vh: number): number[] {
  const rootRect = root.getBoundingClientRect();
  const tops = sections.map((s) => (s.anchor ? (s.anchor as unknown as Element).getBoundingClientRect().top : rootRect.top));
  const out: number[] = [];
  for (let i = 0; i < sections.length; i++) {
    const top = tops[i]!;
    const bottom = i + 1 < sections.length ? tops[i + 1]! : rootRect.bottom;
    if (top < vh && bottom > 0) out.push(i);
  }
  return out;
}

async function report(): Promise<void> {
  const { root, sections } = pageSections(document);
  const hashes = new Set<string>();
  for (const i of visibleSections(root, sections, window.innerHeight)) {
    hashes.add(await sectionHash(sections[i]!.text));
    if (hashes.size >= 100) break;
  }
  const msg: PageReport = { type: "page", url: location.origin + location.pathname, sections: [...hashes] };
  try {
    await chrome.runtime.sendMessage(msg);
  } catch {
    /* service worker restarting; next event will retry */
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
function schedule(): void {
  clearTimeout(timer);
  timer = setTimeout(() => void report(), 400);
}

/** IntersectionObserver wakes us when headings enter/leave; scroll/resize are covered by it too. */
function start(): void {
  const io = new IntersectionObserver(schedule, { threshold: [0, 0.5, 1] });
  const { root, sections } = pageSections(document);
  io.observe(root);
  for (const s of sections) if (s.anchor) io.observe(s.anchor as unknown as Element);
  addEventListener("resize", schedule, { passive: true });
  document.addEventListener("visibilitychange", schedule);
  schedule();
}

if (typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.runtime?.id) {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}
