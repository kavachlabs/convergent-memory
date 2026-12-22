/** Browser entry: hash router, polling, banners, operator popover, chart interaction, copy buttons. */
import { clearAdminToken, loadAdminToken, saveAdminToken, scrubbedUrl, type StorageLike } from "./adminToken";
import { fetchDashboard, resolveSource, type DashboardSnapshot, type SeriesPoint } from "./api";
import { chartKeydown, indexAtX, pointReadout } from "./charts";
import { mockSnapshot } from "./mock";
import { activityChart, activityData, bannerFor, isKiosk, renderApp, routeFor, type ViewCtx } from "./views";

const FOCUSABLE = "a[href],button,input,[tabindex]";

/** Stable identity key for preserving focus across #app re-renders. */
export function focusKey(el: Element | null): string | null {
  if (!el) return null;
  const k = el.getAttribute("data-focus-key");
  if (k) return `k:${k}`;
  const href = el.getAttribute("href");
  if (href) return `href:${href}`;
  const copy = el.getAttribute("data-copy");
  if (copy) return `copy:${copy}`;
  if (el.id) return `id:${el.id}`;
  const pop = el.getAttribute("popovertarget");
  if (pop) return `pop:${pop}`;
  return null;
}

/** Resolve a point timestamp cursor back to its current index in the 120-point series. */
export function cursorIndexFor(series: readonly Pick<SeriesPoint, "t">[], cursorT: number | null): number | null {
  if (cursorT === null) return null;
  const i = series.findIndex((p) => p.t === cursorT);
  return i >= 0 ? i : null;
}

/** Map the URL hash to the top-level nav segment (#/room/... stays under Rooms). */
export function activeNavSegment(hash: string): string {
  const seg = hash.split("/")[1] ?? "";
  return seg === "room" ? "" : seg;
}

export interface MountOpts {
  fetch?: typeof fetch;
  pollMs?: number;
  now?: () => number;
  storage?: StorageLike | null;
}

export interface DashboardController {
  refresh: () => Promise<void>;
  paint: () => void;
  destroy: () => void;
}

export function mountDashboard(opts: MountOpts = {}): DashboardController {
  const $ = (id: string): HTMLElement => document.getElementById(id)!;
  const app = $("app");
  const banner = $("banner");
  const live = $("live");
  const fetchFn = opts.fetch ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const pollMs = opts.pollMs ?? 5000;

  // A token must never live in a URL: drop a legacy ?admin_token= from the address bar without using it.
  const scrubbed = scrubbedUrl(location.href);
  if (scrubbed !== null) history.replaceState(null, "", scrubbed);
  const source = resolveSource(location.search, location.origin);
  const kiosk = isKiosk(location.search);
  document.body.classList.toggle("is-kiosk", kiosk);
  const store =
    opts.storage !== undefined
      ? opts.storage
      : (() => {
          try {
            return sessionStorage;
          } catch {
            return null;
          }
        })();

  let snapshot: DashboardSnapshot | null = null;
  let error: string | null = null;
  let lastOk: number | null = null;
  let cursorT: number | null = null;
  let lastBanner = "";
  let lastAppHtml = "";

  const cursorIndex = (): number | null => (snapshot ? cursorIndexFor(snapshot.series, cursorT) : null);

  const ctx = (): ViewCtx => ({
    now: now(),
    base: source.kind === "gateway" ? source.base : location.origin.replace(/\/+$/, ""),
    mock: source.kind === "mock",
    kiosk,
    error,
    cursor: cursorIndex(),
  });

  const ac = new AbortController();
  const { signal } = ac;

  // ---- Operator token: an "Operator" button + popover; the token is kept in sessionStorage for this tab only. ----
  const adminBox = $("admin");
  const adminInput = $("admin-token") as HTMLInputElement;
  const adminState = $("admin-state");
  const adminClear = $("admin-clear");
  const opForm = $("op-form");
  function paintAdmin(note = ""): void {
    adminBox.hidden = source.kind !== "gateway";
    const has = !!loadAdminToken(store);
    adminBox.dataset.token = has ? "set" : "unset";
    $("op-state").textContent = has ? ": token set" : ": no token";
    opForm.hidden = has;
    adminClear.hidden = !has;
    adminState.textContent = note || (has ? "Metrics token set for this tab only." : "");
  }
  function useToken(): void {
    const ok = saveAdminToken(store, adminInput.value);
    adminInput.value = "";
    paintAdmin(ok ? "Metrics token set for this tab only." : "Not a valid operator token (32+ printable characters).");
    if (ok) void refresh();
  }
  $("admin-save").addEventListener("click", useToken, { signal });
  adminInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") useToken();
  }, { signal });
  adminClear.addEventListener("click", () => {
    clearAdminToken(store);
    if (snapshot) snapshot = { ...snapshot, gateway: null, series: [] };
    cursorT = null;
    paintAdmin("Token forgotten.");
    paint();
  }, { signal });
  $("op-pop").addEventListener("toggle", (ev) => {
    if ((ev as ToggleEvent).newState === "open" && !opForm.hidden) adminInput.focus();
  }, { signal });
  paintAdmin();

  // ---- Painting ----
  function paintBanner(): void {
    const b = bannerFor(ctx(), lastOk);
    const key = b ? `${b.kind}:${b.text}` : "";
    if (key === lastBanner) return; // role="alert": only re-announce on change
    lastBanner = key;
    banner.hidden = !b;
    banner.className = b ? `banner banner--${b.kind}` : "banner";
    banner.textContent = b?.text ?? "";
  }

  function activeFocusKey(): string | null {
    const a = document.activeElement;
    return a && app.contains(a) && a !== app ? focusKey(a) : null;
  }

  function paint(): void {
    const route = routeFor(location.hash, location.search);
    const cur = activeNavSegment(location.hash);
    document.querySelectorAll<HTMLAnchorElement>(".nav a").forEach((a) => {
      const on = (a.getAttribute("href") ?? "").split("/")[1] === cur;
      a.classList.toggle("on", on);
      if (on) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    paintBanner();
    const html = renderApp(route, snapshot, ctx());
    if (html === lastAppHtml) return;
    const fk = activeFocusKey();
    app.innerHTML = html;
    lastAppHtml = html;
    if (fk) ([...app.querySelectorAll(FOCUSABLE)].find((el) => focusKey(el) === fk) as HTMLElement | undefined)?.focus({ preventScroll: true });
  }

  async function refresh(): Promise<void> {
    try {
      snapshot =
        source.kind === "mock"
          ? mockSnapshot(now())
          : await fetchDashboard(source.base, source.rooms, snapshot, fetchFn, now(), loadAdminToken(store));
      error = null;
      lastOk = snapshot.generated_at;
      if (cursorT !== null && cursorIndex() === null) cursorT = null;
    } catch (err) {
      error = err instanceof Error ? err.message : "unknown error";
    }
    paint();
  }

  // ---- Activity chart: pointer crosshair and keyboard stepping, re-rendered in place ----
  function repaintChart(): void {
    const fig = document.getElementById("chart-activity");
    if (!fig || !snapshot) return;
    const focused = document.activeElement === fig;
    fig.outerHTML = activityChart(snapshot, ctx());
    if (focused) document.getElementById("chart-activity")?.focus({ preventScroll: true });
  }
  app.addEventListener("keydown", (ev) => {
    const fig = (ev.target as HTMLElement).closest?.("#chart-activity");
    if (!fig || !snapshot || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const { times, series } = activityData(snapshot);
    const step = chartKeydown(cursorIndex(), ev.key, times, series);
    if (!step) return;
    ev.preventDefault();
    cursorT = step.cursor === null ? null : (snapshot.series[step.cursor]?.t ?? null);
    live.textContent = step.live;
    repaintChart();
  }, { signal });
  app.addEventListener("pointermove", (ev) => {
    const svg = (ev.target as Element).closest?.("#chart-activity svg") as SVGSVGElement | null;
    if (!svg || !snapshot) return;
    const box = svg.getBoundingClientRect();
    const w = Number(svg.dataset.w);
    const xv = ((ev.clientX - box.left) / Math.max(1, box.width)) * w;
    const i = indexAtX(xv, Number(svg.dataset.l), Number(svg.dataset.r), Number(svg.dataset.n));
    const nextT = i === null ? null : (snapshot.series[i]?.t ?? null);
    if (nextT === cursorT) return;
    cursorT = nextT;
    repaintChart();
  }, { signal });
  app.addEventListener(
    "pointerleave",
    (ev) => {
      if ((ev.target as Element | null)?.id !== "chart-activity") return;
      if (cursorT !== null && document.activeElement?.id !== "chart-activity") {
        cursorT = null;
        repaintChart();
      }
    },
    { capture: true, signal },
  );
  app.addEventListener("focusin", (ev) => {
    // Announce where the cursor is when the chart regains focus.
    if ((ev.target as HTMLElement).id === "chart-activity" && snapshot) {
      const cur = cursorIndex();
      if (cur !== null) {
        const { times, series } = activityData(snapshot);
        live.textContent = pointReadout(times, series, cur);
      }
    }
  }, { signal });

  // ---- Copy buttons (data-copy) ----
  app.addEventListener("click", (ev) => {
    const btn = (ev.target as Element).closest?.("button[data-copy]") as HTMLButtonElement | null;
    if (!btn) return;
    const text = btn.dataset.copy ?? "";
    const done = (ok: boolean): void => {
      const was = btn.textContent;
      btn.textContent = ok ? "Copied" : "Copy failed";
      live.textContent = ok ? "Copied to clipboard" : "Copy failed: select the text and copy it manually";
      setTimeout(() => {
        if (btn.isConnected) btn.textContent = was;
      }, 1500);
    };
    navigator.clipboard?.writeText(text).then(() => done(true), () => done(false)) ?? done(false);
  }, { signal });

  // Skip link: move focus without touching the hash router.
  $("skip").addEventListener("click", (ev) => {
    ev.preventDefault();
    app.focus();
  }, { signal });

  addEventListener(
    "hashchange",
    () => {
      cursorT = null;
      paint();
      app.focus({ preventScroll: true });
    },
    { signal },
  );

  let timer: ReturnType<typeof setInterval> | null = null;
  if (pollMs > 0) {
    void refresh();
    timer = setInterval(() => void refresh(), pollMs);
  }

  return {
    refresh,
    paint,
    destroy: () => {
      ac.abort();
      if (timer !== null) clearInterval(timer);
    },
  };
}

if (typeof document !== "undefined" && document.getElementById("app") && typeof location !== "undefined") {
  mountDashboard();
}
