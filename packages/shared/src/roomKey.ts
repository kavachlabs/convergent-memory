/**
 * Room keys (spec section 4): roomId = surface + ":" + canonicalSubject
 *   web:  "web:" + origin + path         e.g. web:docs.example.com/quickstart
 *         (hot-page section room:          web:docs.example.com/quickstart#s=<section_hash>)
 *   pkg:  "pkg:" + registry + "/" + name e.g. pkg:npm/@acme/sdk
 *   cli:  "cli:" + tool                  e.g. cli:supabase
 *
 * The roomId string is what is passed to `idFromName`. Query strings, fragments, tokens and session ids
 * must be stripped by the client (client-core) before calling these helpers; these helpers reject them.
 */

import { err, ok, type Result } from "./result";

export type Surface = "web" | "pkg" | "cli";
export const SURFACES: readonly Surface[] = ["web", "pkg", "cli"];

export type Registry = "npm" | "pypi" | "crates" | "go" | "rubygems" | "maven" | "nuget" | "conan" | "vcpkg";
export const REGISTRIES: readonly Registry[] = [
  "npm",
  "pypi",
  "crates",
  "go",
  "rubygems",
  "maven",
  "nuget",
  "conan",
  "vcpkg",
];

export type RoomKey =
  | { surface: "web"; origin: string; path: string; section?: string }
  | { surface: "pkg"; registry: Registry; name: string }
  | { surface: "cli"; tool: string };

export const MAX_ROOM_ID_LENGTH = 512;

/** Host[:port], lower-case. Bare hostnames (e.g. localhost) are allowed for the demo. */
export const ORIGIN_RE =
  /^(?=.{1,253}(?::\d{1,5})?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
/** Canonical URL path: leading "/", no empty/"."/".." segments, no trailing "/" (except root), restricted chars. */
export const PATH_RE = /^\/(?:[A-Za-z0-9._~@:+,=-]|%[0-9A-F]{2})*(?:\/(?:[A-Za-z0-9._~@:+,=-]|%[0-9A-F]{2})+)*$/;
export const SECTION_HASH_RE = /^[0-9a-f]{64}$/;
export const CLI_TOOL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const PKG_NAME_RE: Readonly<Record<Registry, RegExp>> = {
  npm: /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/,
  pypi: /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
  crates: /^[a-z0-9][a-z0-9_-]{0,63}$/,
  go: /^[a-z0-9.-]+(?:\/[A-Za-z0-9._~-]+)+$/,
  rubygems: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  maven: /^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$/,
  nuget: /^[a-z0-9][a-z0-9._-]{0,99}$/,
  conan: /^[a-z0-9][a-z0-9._+-]{0,63}$/,
  vcpkg: /^[a-z0-9][a-z0-9._+-]{0,63}$/,
};

/** Normalise a package name to its registry's canonical case/spelling (no validation). */
export function normalizePackageName(registry: Registry, name: string): string {
  const n = name.trim();
  switch (registry) {
    case "npm":
    case "crates":
    case "nuget":
    case "conan":
    case "vcpkg":
      return n.toLowerCase();
    case "pypi":
      return n.toLowerCase().replace(/[-_.]+/g, "-"); // PEP 503
    default:
      return n;
  }
}

/** Normalise a URL path: collapse "//", drop trailing "/" (except root), upper-case percent escapes. */
export function normalizePath(path: string): string {
  let p = path.startsWith("/") ? path : "/" + path;
  p = p.replace(/\/{2,}/g, "/").replace(/%[0-9a-fA-F]{2}/g, (m) => m.toUpperCase());
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

export function normalizeOrigin(origin: string): string {
  return origin.trim().toLowerCase().replace(/\.$/, "");
}

function validateKey(key: RoomKey): Result<RoomKey> {
  switch (key.surface) {
    case "web": {
      if (!ORIGIN_RE.test(key.origin)) return err("bad_format", "origin", "invalid origin");
      if (!PATH_RE.test(key.path) || key.path.length > 400) return err("bad_format", "path", "invalid path");
      if (key.path.split("/").some((s) => s === "." || s === "..")) return err("bad_format", "path", "dot segment");
      if (key.section !== undefined && !SECTION_HASH_RE.test(key.section))
        return err("bad_format", "section", "invalid section hash");
      return ok(key);
    }
    case "pkg": {
      if (!REGISTRIES.includes(key.registry)) return err("bad_format", "registry", "unknown registry");
      const re = PKG_NAME_RE[key.registry];
      if (key.name.length > 214 || !re.test(key.name)) return err("bad_format", "name", "invalid package name");
      return ok(key);
    }
    case "cli":
      if (!CLI_TOOL_RE.test(key.tool)) return err("bad_format", "tool", "invalid tool name");
      return ok(key);
    default:
      return err("bad_format", "surface", "unknown surface");
  }
}

/** canonicalSubject per section 4 (without the surface prefix). Assumes a valid, normalised key. */
export function canonicalSubject(key: RoomKey): string {
  switch (key.surface) {
    case "web":
      return key.origin + key.path + (key.section ? "#s=" + key.section : "");
    case "pkg":
      return key.registry + "/" + key.name;
    case "cli":
      return key.tool;
  }
}

/** Normalise + validate a key, then build its roomId string. */
export function buildRoomId(key: RoomKey): Result<string> {
  let k: RoomKey;
  switch (key.surface) {
    case "web":
      k = { surface: "web", origin: normalizeOrigin(key.origin), path: normalizePath(key.path) };
      if (key.section !== undefined) k.section = key.section.toLowerCase();
      break;
    case "pkg":
      k = { surface: "pkg", registry: key.registry, name: normalizePackageName(key.registry, key.name) };
      break;
    case "cli":
      k = { surface: "cli", tool: key.tool.trim().toLowerCase() };
      break;
    default:
      return err("bad_format", "surface", "unknown surface");
  }
  const v = validateKey(k);
  if (!v.ok) return v;
  const id = k.surface + ":" + canonicalSubject(k);
  if (id.length > MAX_ROOM_ID_LENGTH) return err("too_large", "", "room id too long");
  return ok(id);
}

/** Like buildRoomId but throws on invalid input. */
export function roomIdOf(key: RoomKey): string {
  const r = buildRoomId(key);
  if (!r.ok) throw new Error(`invalid room key: ${r.error.path} ${r.error.message}`);
  return r.value;
}

export const webRoomId = (origin: string, path: string, section?: string): Result<string> =>
  buildRoomId(section === undefined ? { surface: "web", origin, path } : { surface: "web", origin, path, section });
export const pkgRoomId = (registry: Registry, name: string): Result<string> =>
  buildRoomId({ surface: "pkg", registry, name });
export const cliRoomId = (tool: string): Result<string> => buildRoomId({ surface: "cli", tool });

/**
 * Parse a roomId string. Strict: the string must already be canonical (parse(build(k)) round-trips and a
 * non-canonical spelling is rejected), so two spellings can never name two different rooms.
 */
export function parseRoomId(roomId: unknown): Result<RoomKey> {
  if (typeof roomId !== "string") return err("bad_type", "", "room id must be a string");
  if (roomId.length > MAX_ROOM_ID_LENGTH) return err("too_large", "", "room id too long");
  const colon = roomId.indexOf(":");
  if (colon < 0) return err("bad_format", "", "missing surface");
  const surface = roomId.slice(0, colon);
  const rest = roomId.slice(colon + 1);
  let key: RoomKey;
  if (surface === "web") {
    const slash = rest.indexOf("/");
    if (slash < 0) return err("bad_format", "", "web room needs a path");
    const origin = rest.slice(0, slash);
    let path = rest.slice(slash);
    let section: string | undefined;
    const hashAt = path.indexOf("#");
    if (hashAt >= 0) {
      const frag = path.slice(hashAt);
      path = path.slice(0, hashAt);
      if (!frag.startsWith("#s=")) return err("bad_format", "section", "only #s=<section_hash> allowed");
      section = frag.slice(3);
    }
    key = section === undefined ? { surface: "web", origin, path } : { surface: "web", origin, path, section };
  } else if (surface === "pkg") {
    const slash = rest.indexOf("/");
    if (slash < 0) return err("bad_format", "", "pkg room needs registry/name");
    const registry = rest.slice(0, slash) as Registry;
    if (!REGISTRIES.includes(registry)) return err("bad_format", "registry", "unknown registry");
    key = { surface: "pkg", registry, name: rest.slice(slash + 1) };
  } else if (surface === "cli") {
    key = { surface: "cli", tool: rest };
  } else {
    return err("bad_format", "surface", "unknown surface");
  }
  const built = buildRoomId(key);
  if (!built.ok) return built;
  if (built.value !== roomId) return err("bad_format", "", "room id is not canonical");
  return ok(key);
}

export function isValidRoomId(roomId: unknown): roomId is string {
  return parseRoomId(roomId).ok;
}

/** Origin (host[:port]) of a web room, or null for pkg/cli rooms or invalid ids. */
export function roomOrigin(roomId: string): string | null {
  const r = parseRoomId(roomId);
  return r.ok && r.value.surface === "web" ? r.value.origin : null;
}

/** The page room for a (possibly section-split) web room: strips "#s=...". Other rooms unchanged. */
export function pageRoomId(roomId: string): string {
  const i = roomId.indexOf("#s=");
  return roomId.startsWith("web:") && i >= 0 ? roomId.slice(0, i) : roomId;
}

/** Section room id for a hot page: page room + "#s=" + sectionHash. */
export function sectionRoomId(pageRoom: string, sectionHash: string): Result<string> {
  const r = parseRoomId(pageRoomId(pageRoom));
  if (!r.ok) return r;
  if (r.value.surface !== "web") return err("bad_format", "", "only web rooms split by section");
  return webRoomId(r.value.origin, r.value.path, sectionHash);
}
