/**
 * Org independence (review 3, R1): which org ids count as ONE organisation for promotion.
 *
 * A `dns:` org is verified by a TXT record on its own name, so `dns:a1.attacker.com`, `dns:a2.attacker.com`, ... are
 * each a separate verified org for the price of one domain. Everywhere the room counts DISTINCT organisations (k in
 * readyToPromote, representatives, promotion candidates, the per-org socket cap) it counts independence keys instead:
 *  - `dns:<host>` -> `dns:<registrable domain>` (eTLD+1 under the ICANN section of the Public Suffix List, via tldts).
 *    Private-section suffixes (github.io, duckdns.org, ...) are NOT treated as suffixes: every subdomain of such a
 *    service shares the service's key. That is deliberately conservative (several of those services let anyone add a
 *    TXT record to a free subdomain); an honest org hosted there simply counts once with its neighbours.
 *    A host with no ICANN suffix match falls back to itself.
 *  - any other org id (`gh:<login>`) -> the org id itself.
 * The key is an internal grouping only: it is never served, logged or stored.
 */

import { getDomain } from "tldts";

const cache = new Map<string, string>();
const CACHE_MAX = 4096;

export function independenceKey(org: string): string {
  if (!org.startsWith("dns:")) return org;
  const hit = cache.get(org);
  if (hit !== undefined) return hit;
  const host = org.slice(4);
  const reg = getDomain(host, { allowPrivateDomains: false, extractHostname: false, validateHostname: false });
  const key = "dns:" + (reg && reg.length > 0 ? reg : host);
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(org, key);
  return key;
}

/** Number of distinct independence keys among `orgs`. */
export function independentCount(orgs: Iterable<string>): number {
  const s = new Set<string>();
  for (const o of orgs) s.add(independenceKey(o));
  return s.size;
}
