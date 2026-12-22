/**
 * Job 4: retire. Re-fetch each source page on a schedule and recompute its section hashes with
 * @cm/client-core (the same parser/splitter/normaliser the extension runs on the live DOM). A claim's
 * section_hash is a hash of ONE section, so the check is membership: if the bound hash is no longer among
 * the page's section hashes, the section changed and the room moves every claim bound to it out of
 * service (retireBySection; the room decides stale_reverify vs retired).
 * If the claim's docs PR was merged upstream, the room is told so instead (retireMerged -> retired).
 */

import { DEFAULT_ALLOWLIST, htmlSectionHashes, isOriginAllowed, type Allowlist } from "@cm/client-core";
import { deriveOpId, parseRoomId, sha256Hex } from "@cm/shared";
import type { GraphStore } from "../graph/types";

export interface SectionRef {
  room: string;
  /** The section_hash the claims are bound to. */
  section_hash: string;
  /** Where to fetch the page from. */
  url: string;
  /** True if a docs PR for a claim bound to this section was merged upstream. */
  merged?: boolean;
}

/** Section hashes of a fetched page (HTML). Default: client-core htmlSectionHashes. */
export const defaultPageHashes = (html: string): Promise<string[]> => htmlSectionHashes(html);

export interface RetireDeps {
  /** Returns the page's HTML, or null if it cannot be fetched (then nothing is retired). */
  fetchSection: (ref: SectionRef) => Promise<string | null>;
  /** Defaults to client-core htmlSectionHashes. */
  pageHashes?: (html: string) => Promise<string[]>;
  /** Room RPC retireBySection, addressed by room. Returns how many claims changed. */
  retireBySection: (room: string, sectionHash: string, opId: string) => Promise<number>;
  /** Room RPC retireMerged (docs fix merged upstream). Optional: without it, merged refs are only re-checked. */
  retireMerged?: (room: string, sectionHash: string, opId: string) => Promise<number>;
}

export type RetireOutcome =
  | { room: string; section_hash: string; status: "unchanged" }
  | { room: string; section_hash: string; status: "changed" | "merged"; claims_changed: number }
  | { room: string; section_hash: string; status: "fetch_failed" | "error" };

export async function retireStale(refs: readonly SectionRef[], deps: RetireDeps): Promise<RetireOutcome[]> {
  const hashPage = deps.pageHashes ?? defaultPageHashes;
  const out: RetireOutcome[] = [];
  for (const ref of refs) {
    const base = { room: ref.room, section_hash: ref.section_hash };
    try {
      if (ref.merged && deps.retireMerged) {
        const n = await deps.retireMerged(ref.room, ref.section_hash, await deriveOpId("retire_merged", ref.room, ref.section_hash));
        out.push({ ...base, status: "merged", claims_changed: n });
        continue;
      }
      const html = await deps.fetchSection(ref);
      if (html === null) {
        out.push({ ...base, status: "fetch_failed" });
        continue;
      }
      const hashes = [...new Set(await hashPage(html))].sort();
      if (hashes.includes(ref.section_hash)) {
        out.push({ ...base, status: "unchanged" });
        continue;
      }
      // opId binds the old hash to the page version observed: a retry of the same observation dedupes.
      const opId = await deriveOpId("retire", ref.room, ref.section_hash, await sha256Hex(hashes.join(",")));
      const n = await deps.retireBySection(ref.room, ref.section_hash, opId);
      out.push({ ...base, status: "changed", claims_changed: n });
    } catch {
      out.push({ ...base, status: "error" });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Fetch guard (review L10): the retire job fetches only https pages of published-allowlist origins.
// ---------------------------------------------------------------------------------------------

/** Special-use / private suffixes that never name a public docs site (RFC 6761, 6762, 8375, 9476 and common LAN names). */
const PRIVATE_SUFFIXES = [
  "localhost", "local", "internal", "intranet", "lan", "home", "corp", "private", "home.arpa", "arpa",
  "test", "example", "invalid", "onion", "alt", "localdomain",
];

/**
 * True for a host that may be fetched: a DNS name with at least two labels, not an IP literal in any spelling
 * (dotted, decimal, octal, hex, IPv6), not localhost and not under a private / link-local / special-use suffix.
 */
export function isPublicHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!h || h.length > 253 || h.includes("[") || h.includes(":")) return false; // IPv6 literal or port
  if (!/^[a-z0-9.-]+$/.test(h)) return false;
  const labels = h.split(".");
  if (labels.length < 2 || labels.some((l) => l.length === 0 || l.length > 63 || l.startsWith("-") || l.endsWith("-"))) return false;
  // Any all-numeric or hex-looking final label means an IP literal (e.g. 127.0.0.1, 2130706433, 0x7f.1, 0177.0.0.1).
  const tld = labels[labels.length - 1]!;
  if (/^(0x[0-9a-f]*|[0-9]+)$/.test(tld)) return false;
  if (labels.every((l) => /^(0x[0-9a-f]+|[0-9]+)$/.test(l))) return false;
  for (const suf of PRIVATE_SUFFIXES) if (h === suf || h.endsWith("." + suf)) return false;
  return true;
}

/** True iff `url` is https on the default port, with a public hostname on the published allowlist. */
export function isFetchableUrl(url: string, allowlist: Allowlist = DEFAULT_ALLOWLIST): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username || u.password) return false;
  if (!isPublicHostname(u.hostname)) return false;
  return isOriginAllowed(u.host, allowlist);
}

/**
 * Fetch a page for the retire job: only fetchable URLs, redirects followed by hand (at most 3) and each hop
 * re-checked, so an allowlisted site cannot bounce the worker to a private address. Null on any refusal or failure.
 */
export async function fetchPageGuarded(url: string, f: typeof fetch, allowlist: Allowlist = DEFAULT_ALLOWLIST): Promise<string | null> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    if (!isFetchableUrl(current, allowlist)) return null;
    let res: Response;
    try {
      res = await f(current, { headers: { accept: "text/html,text/markdown" }, redirect: "manual" });
    } catch {
      return null;
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) return null;
      try {
        current = new URL(loc, current).toString();
      } catch {
        return null;
      }
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return res.text();
  }
  return null;
}

/** Page URL of a web room (https), or null when its origin is not fetchable (allowlist + public host). */
export function roomUrl(room: string, allowlist: Allowlist = DEFAULT_ALLOWLIST): string | null {
  const r = parseRoomId(room);
  if (!r.ok || r.value.surface !== "web") return null;
  const url = `https://${r.value.origin}${r.value.path}`;
  return isFetchableUrl(url, allowlist) ? url : null;
}

/** Distinct (room, section_hash) pairs of live converged claims in the graph. */
export async function listSectionRefs(store: GraphStore, allowlist: Allowlist = DEFAULT_ALLOWLIST): Promise<SectionRef[]> {
  const seen = new Map<string, SectionRef>();
  for (const n of await store.nodesByType("Claim", { origin: "converged" })) {
    const state = n.props.state;
    if (state === "retired" || typeof n.props.section_hash !== "string" || typeof n.props.room !== "string") continue;
    const url = roomUrl(n.props.room, allowlist);
    if (!url) continue;
    const key = `${n.props.room}|${n.props.section_hash}`;
    const merged = (n.props.docs_pr as { state?: unknown } | undefined)?.state === "merged" || seen.get(key)?.merged === true;
    seen.set(key, { room: n.props.room, section_hash: n.props.section_hash, url, ...(merged ? { merged: true } : {}) });
  }
  return [...seen.values()].sort((a, b) => (a.room + a.section_hash).localeCompare(b.room + b.section_hash));
}
