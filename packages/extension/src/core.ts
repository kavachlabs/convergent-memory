/**
 * The extension's seam to @cm/client-core. There is no extension-local hashing, keying or allowlist:
 * section hashes, room ids and the allowlist are client-core's, so the extension, the local MCP server
 * and the dream worker agree byte for byte.
 */

import { DEFAULT_ALLOWLIST, roomForUrl, sectionHash, type Allowlist } from "@cm/client-core";

export interface CoreApi {
  computeSectionHash(text: string): string | Promise<string>;
  roomIdForUrl(url: string): string | null;
}

export const computeSectionHash = (text: string): Promise<string> => sectionHash(text);

export function roomIdForUrl(url: string): string | null {
  return roomForUrl(url, DEFAULT_ALLOWLIST);
}

/**
 * Chrome match patterns for manifest.json (content_scripts.matches and host_permissions), derived from the
 * published allowlist. https only, except the local demo site (served over http in the local cluster).
 * "*.suffix" entries become "https://*.suffix/*"; "host:port" entries keep their port.
 */
export const HTTP_ALLOWED_HOSTS: ReadonlySet<string> = new Set(["demo.rooms.local"]);

export function manifestMatchPatterns(list: Allowlist = DEFAULT_ALLOWLIST): string[] {
  const out: string[] = [];
  for (const raw of list.origins) {
    const e = raw.toLowerCase();
    const host = e.replace(/:\d{1,5}$/, "");
    const scheme = HTTP_ALLOWED_HOSTS.has(host) ? "*" : "https";
    out.push(`${scheme}://${e}/*`);
  }
  return [...new Set(out)];
}
