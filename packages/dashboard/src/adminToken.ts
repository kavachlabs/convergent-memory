/**
 * Read-only METRICS_TOKEN for GET /v1/metrics (never the write-capable ADMIN_TOKEN; N9). It is pasted into a password field and kept in sessionStorage only (per tab,
 * gone when the tab closes). It is NEVER read from or written to a URL: a token in a query string ends up in
 * browser history, server and proxy access logs and Referer headers. A legacy `?admin_token=` is scrubbed from the
 * address bar and ignored.
 */

export const ADMIN_TOKEN_KEY = "cm.dashboard.metrics_token";
/** The gateway requires METRICS_TOKEN to be at least 32 characters; anything shorter cannot be right. */
export const ADMIN_TOKEN_MIN = 32;
const TOKEN_RE = /^[\x21-\x7e]{32,512}$/;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function loadAdminToken(store: StorageLike | null | undefined): string | undefined {
  try {
    const v = store?.getItem(ADMIN_TOKEN_KEY);
    return v && TOKEN_RE.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Store a pasted token (trimmed). False (and nothing stored) if it cannot be an operator token. */
export function saveAdminToken(store: StorageLike | null | undefined, raw: string): boolean {
  const t = raw.trim();
  if (!store || !TOKEN_RE.test(t)) return false;
  try {
    store.setItem(ADMIN_TOKEN_KEY, t);
    return true;
  } catch {
    return false;
  }
}

export function clearAdminToken(store: StorageLike | null | undefined): void {
  try {
    store?.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    /* storage unavailable */
  }
}

/**
 * The address-bar URL with any `admin_token` parameter removed, or null when there is none. The value is discarded,
 * never used: links carrying a token must not work, so nobody keeps sharing them.
 */
export function scrubbedUrl(href: string): string | null {
  const u = new URL(href);
  if (!u.searchParams.has("admin_token")) return null;
  u.searchParams.delete("admin_token");
  return u.pathname + u.search + u.hash;
}
