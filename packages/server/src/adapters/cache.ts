/**
 * Digest cache adapter (section 9).
 *
 * - ADAPTER=cloudflare: Cache API (`caches.default`) keyed by a synthetic URL.
 * - ADAPTER=workerd:    Cache API when the runtime provides one (disk cache, `--experimental`), otherwise a
 *                       no-op: reads fall through to the Room DO, whose in-memory digest is the cheap path.
 *
 * Keys (synthetic URL, never fetched):
 *   https://cm-cache.invalid/digest/<encodeURIComponent(roomId)>/v<digestVersion>   bounded TTL (VERSION_TTL_S)
 *   https://cm-cache.invalid/digest/<encodeURIComponent(roomId)>/latest              short TTL, purged on promotion
 *   https://cm-cache.invalid/status/<encodeURIComponent(roomId)>                      short TTL (STATUS_TTL_S)
 *
 * The Cache API is per data centre / per node: `purgeDigest` only reaches the local cache. Correctness does not
 * depend on it: clients fetch `?v=<N>` after a `digest_changed` frame, and every entry has a short TTL as a
 * backstop. Version entries are NOT treated as immutable (a version's content is only a pure function of N
 * once the room guarantees it), so they get a bounded TTL and responses must revalidate. Cache failures never throw; they degrade to calling `load`.
 */

import type { Digest } from "@cm/shared";
import type { Env } from "../env";

export const LATEST_TTL_S = 30;
/** Bounded: version entries are not trusted to be immutable. */
export const VERSION_TTL_S = 60;
export const STATUS_TTL_S = 15;

export interface CachedDigest {
  /** Digest JSON, exactly as stored. */
  body: string;
  digest_version: number;
  /** True when served from cache without calling `load` (the room was not woken). */
  hit: boolean;
}

function cacheKey(roomId: string, which: number | "latest"): Request {
  const leaf = which === "latest" ? "latest" : "v" + which;
  return new Request(`https://cm-cache.invalid/digest/${encodeURIComponent(roomId)}/${leaf}`);
}

function cacheStore(env: Pick<Env, "ADAPTER">): Cache | null {
  try {
    if (env.ADAPTER !== "cloudflare" && env.ADAPTER !== "workerd") return null;
    const c = (globalThis as { caches?: { default?: Cache } }).caches;
    return c?.default ?? null;
  } catch {
    return null;
  }
}

async function readEntry(cache: Cache, key: Request): Promise<CachedDigest | null> {
  try {
    const res = await cache.match(key);
    if (!res) return null;
    const v = Number(res.headers.get("x-cm-digest-version"));
    if (!Number.isSafeInteger(v)) return null;
    return { body: await res.text(), digest_version: v, hit: true };
  } catch {
    return null;
  }
}

async function writeEntry(cache: Cache, key: Request, body: string, version: number, ttl: number): Promise<void> {
  try {
    await cache.put(
      key,
      new Response(body, {
        headers: {
          "content-type": "application/json",
          "cache-control": `public, max-age=${ttl}`,
          "x-cm-digest-version": String(version),
        },
      }),
    );
  } catch {
    /* cache is best effort */
  }
}

/**
 * Serve a room digest through the cache. `version` is the `?v=` the client asked for (undefined = latest).
 * A hit never calls `load` (so never wakes the room).
 */
export async function getDigestCached(
  env: Pick<Env, "ADAPTER">,
  roomId: string,
  version: number | undefined,
  load: () => Promise<Digest>,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<CachedDigest> {
  const cache = cacheStore(env);
  if (cache) {
    const hit = await readEntry(cache, cacheKey(roomId, version ?? "latest"));
    if (hit) return hit;
    // N13 / R9: a miss for an explicit ?v=N. Only use the `latest` shortcut when N > latest + 1 (random future
    // probes), never when N === latest + 1 (where a stale regional `latest` cache would wrongly return N-1 for ?v=N).
    if (version !== undefined) {
      const latest = await readEntry(cache, cacheKey(roomId, "latest"));
      if (latest && version > latest.digest_version + 1) return latest;
    }
  }
  const digest = await load();
  const body = JSON.stringify(digest);
  const actual = digest.digest_version;
  if (cache) {
    const puts: Promise<void>[] = [];
    // Store under the version actually loaded, never under a newer one.
    puts.push(writeEntry(cache, cacheKey(roomId, actual), body, actual, VERSION_TTL_S));
    if (version === undefined || actual >= version)
      puts.push(writeEntry(cache, cacheKey(roomId, "latest"), body, actual, LATEST_TTL_S));
    const all = Promise.all(puts);
    if (waitUntil) waitUntil(all);
    else await all;
  }
  return { body, digest_version: actual, hit: false };
}

/** How many versions below the new one `purgeDigest` also drops (the Cache API cannot list keys). */
const PURGE_VERSION_SPAN = 16;

/**
 * Drop the cached `latest`, status and `v<N>` entries for a room: the new version and the previous
 * PURGE_VERSION_SPAN versions (anything older has outlived VERSION_TTL_S). Called by the Room DO after a bump.
 * Never throws.
 */
export async function purgeDigest(env: Pick<Env, "ADAPTER">, roomId: string, digestVersion: number): Promise<void> {
  try {
    const cache = cacheStore(env);
    if (!cache) return;
    const ops: Promise<boolean>[] = [cache.delete(cacheKey(roomId, "latest")), cache.delete(statusKey(roomId))];
    for (let v = digestVersion; v >= Math.max(0, digestVersion - PURGE_VERSION_SPAN); v--) ops.push(cache.delete(cacheKey(roomId, v)));
    await Promise.allSettled(ops);
  } catch {
    /* ignore */
  }
}

function statusKey(roomId: string): Request {
  return new Request(`https://cm-cache.invalid/status/${encodeURIComponent(roomId)}`);
}

/** Room status through the cache (short TTL). A hit never wakes the room. Cache failures degrade to `load`. */
export async function getStatusCached<T extends object>(
  env: Pick<Env, "ADAPTER">,
  roomId: string,
  load: () => Promise<T>,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<{ status: T; hit: boolean }> {
  const cache = cacheStore(env);
  const key = statusKey(roomId);
  if (cache) {
    try {
      const res = await cache.match(key);
      if (res) return { status: (await res.json()) as T, hit: true };
    } catch {
      /* fall through */
    }
  }
  const status = await load();
  if (cache) {
    const put = cache
      .put(
        key,
        new Response(JSON.stringify(status), {
          headers: { "content-type": "application/json", "cache-control": `public, max-age=${STATUS_TTL_S}` },
        }),
      )
      .catch(() => undefined);
    if (waitUntil) waitUntil(put);
    else await put;
  }
  return { status, hit: false };
}
