/**
 * URL keying (spec sections 4 and 7): strip query strings, fragments, userinfo, path parameters
 * (";jsessionid=..."), session-id and token-looking path segments, then build the room id with the
 * @cm/shared room-key helpers. Non-allowlisted subjects return null: nothing is ever keyed for them.
 */

import {
  cliRoomId,
  normalizePath,
  pkgRoomId,
  REGISTRIES,
  webRoomId,
  type Registry,
  type RoomTarget,
} from "@cm/shared";
import { DEFAULT_ALLOWLIST, isCliAllowed, isOriginAllowed, isPackageAllowed, type Allowlist } from "./allowlist";
import { isOpaqueToken } from "./patterns";

export interface StrippedUrl {
  /** host[:port], lower-case, default port removed. */
  origin: string;
  /** Canonical path: leading "/", no trailing "/", no query/fragment/params. */
  path: string;
}

const SESSION_SEGMENT_RES: readonly RegExp[] = [
  /^\(S\([^)]*\)\)$/i, // ASP.NET cookieless session
  /^\(\(?[A-Za-z0-9_-]{16,}\)?\)$/,
  /^(?:sessionid|session_id|sid|jsessionid|phpsessid|sessid)[=_-]?[\w-]*$/i,
];

function isSecretSegment(seg: string): boolean {
  if (SESSION_SEGMENT_RES.some((r) => r.test(seg))) return true;
  return isOpaqueToken(seg);
}

/** Strip a page URL to (origin, path). Returns null for non-http(s) or unparseable URLs. */
export function stripUrl(url: string): StrippedUrl | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.hostname === "") return null;
  const origin = u.host.toLowerCase().replace(/\.(?=$|:)/, "");
  const segs: string[] = [];
  for (const raw of u.pathname.split("/")) {
    const seg = raw.split(";")[0]!; // path parameters, e.g. ";jsessionid=..."
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      segs.pop();
      continue;
    }
    if (isSecretSegment(seg)) continue;
    segs.push(seg);
  }
  let path = "/" + segs.join("/");
  path = path.replace(/\/index(?:\.html?)?$/i, "") || "/";
  return { origin, path: normalizePath(path) };
}

/** Room id for a page URL, or null if the URL is not allowlisted / cannot be keyed canonically. */
export function roomForUrl(url: string, allowlist: Allowlist = DEFAULT_ALLOWLIST): string | null {
  const s = stripUrl(url);
  if (!s || !isOriginAllowed(s.origin, allowlist)) return null;
  const r = webRoomId(s.origin, s.path);
  return r.ok ? r.value : null;
}

/** Section room id for a hot page (page room + "#s=<section_hash>"). */
export function roomForUrlSection(url: string, sectionHash: string, allowlist: Allowlist = DEFAULT_ALLOWLIST): string | null {
  const s = stripUrl(url);
  if (!s || !isOriginAllowed(s.origin, allowlist)) return null;
  const r = webRoomId(s.origin, s.path, sectionHash);
  return r.ok ? r.value : null;
}

/** Room id for "<registry>/<name>" (e.g. "npm/@acme/sdk"), or null. */
export function roomForPackage(spec: string, allowlist: Allowlist = DEFAULT_ALLOWLIST): string | null {
  const i = spec.indexOf("/");
  if (i <= 0) return null;
  const registry = spec.slice(0, i).toLowerCase() as Registry;
  const name = spec.slice(i + 1);
  if (!REGISTRIES.includes(registry)) return null;
  if (!isPackageAllowed(registry, name, allowlist)) return null;
  const r = pkgRoomId(registry, name);
  return r.ok ? r.value : null;
}

export function roomForCli(tool: string, allowlist: Allowlist = DEFAULT_ALLOWLIST): string | null {
  if (!isCliAllowed(tool, allowlist)) return null;
  const r = cliRoomId(tool);
  return r.ok ? r.value : null;
}

/** Room id for any lookup target (url | package | cli); null if not allowlisted. */
export function roomForTarget(target: RoomTarget, allowlist: Allowlist = DEFAULT_ALLOWLIST): string | null {
  if ("url" in target) return roomForUrl(target.url, allowlist);
  if ("package" in target) return roomForPackage(target.package, allowlist);
  return roomForCli(target.cli, allowlist);
}
