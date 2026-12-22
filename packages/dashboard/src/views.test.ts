/** Lane D1 (SPEC-FRONTEND 3.1, 6): view states, escaping on the new pages, chart keyboard helpers, kiosk, sealed split. */
import { FIX_KINDS } from "@cm/shared";
import { describe, expect, it } from "vitest";
import type { DashboardSnapshot, RoomView } from "./api";
import { chartKeydown, indexAtX, lineChart, pointReadout, stepCursor, type LineSeries } from "./charts";
import indexHtml from "./index.html?raw";
import { mockSnapshot } from "./mock";

const nodeFs = (globalThis as { process?: { getBuiltinModule?: (id: string) => { readFileSync(u: URL, enc: string): string } } }).process?.getBuiltinModule?.("node:fs");
const stylesCss = nodeFs!.readFileSync(new URL("./styles.css", import.meta.url), "utf8");
import {
  activityChart,
  bannerFor,
  healthOf,
  isKiosk,
  metricsView,
  parseRoute,
  poisonView,
  render,
  renderApp,
  roomHref,
  roomView,
  routeFor,
  statusView,
  type Route,
} from "./views";

const NOW = 1_800_000_000_000;
const mock = mockSnapshot(NOW);
const empty: DashboardSnapshot = { generated_at: NOW, gateway: null, rooms: [], series: [] };
const emptyOperator: DashboardSnapshot = { ...empty, gateway: { ...mock.gateway, counters: {}, cache_hit_rate: null } };

const ROUTES: Route[] = [
  { page: "overview" },
  { page: "room", id: mock.rooms[0]!.room },
  { page: "room", id: "web:missing.example/x" },
  { page: "metrics" },
  { page: "poison" },
  { page: "status" },
  { page: "notfound" },
];

describe("every view renders in mock, empty and error states", () => {
  const snaps: [string, DashboardSnapshot][] = [["mock", mock], ["empty", empty], ["empty with operator", emptyOperator]];
  for (const [name, s] of snaps)
    for (const route of ROUTES)
      it(`${name}: ${route.page}${route.page === "room" ? ` ${route.id}` : ""}`, () => {
        const html = render(route, s, NOW, { mock: name === "mock" });
        expect(html.length).toBeGreaterThan(40);
        expect(html).not.toMatch(/undefined|NaN|\[object/);
        // Stale (last fetch failed but we have data): dimmed, with the time the data is from.
        const stale = renderApp(route, s, { now: NOW + 120_000, error: "fetch failed" });
        expect(stale).toContain('class="is-stale"');
        expect(stale).toContain("08:00:00 UTC");
        expect(stale).toContain("2m ago");
      });
  for (const route of ROUTES)
    it(`loading and first-load error: ${route.page}`, () => {
      const loading = renderApp(route, null, { now: NOW });
      expect(loading).toContain('aria-busy="true"');
      expect(loading).toContain('class="skeleton');
      const err = renderApp(route, null, { now: NOW, error: "<script>alert(1)</script>" });
      expect(err).toContain("No data from the gateway");
      expect(err).not.toContain("<script>");
      expect(err).toContain("&lt;script&gt;");
      expect(err).toContain('href="?mock=1"');
    });
  it("empty states say what to do next", () => {
    expect(render({ page: "overview" }, empty, NOW)).toContain("No rooms to show");
    expect(render({ page: "metrics" }, emptyOperator, NOW)).toContain("Collecting samples");
    expect(render({ page: "poison" }, empty, NOW)).toContain("Nothing promoted");
    const lonely: RoomView = { ...mock.rooms[0]!, recent: [], claims: { active: 0, contested: 0, stale_reverify: 0, retired: 0 }, receipts: { resolved: 0, failed: 0 } };
    expect(roomView({ ...empty, rooms: [lonely] }, lonely.room, NOW)).toContain("Nothing promoted yet");
  });
});

describe("mock and error banners", () => {
  it("mock is loud and wins; error carries the time of the last good data without relative age drift", () => {
    expect(bannerFor({ mock: true, error: "x", now: NOW }, NOW)!.kind).toBe("mock");
    expect(bannerFor({ mock: false, error: null, now: NOW }, NOW)).toBeNull();
    const b1 = bannerFor({ mock: false, error: "HTTP 502", now: NOW + 5_000 }, NOW)!;
    const b2 = bannerFor({ mock: false, error: "HTTP 502", now: NOW + 65_000 }, NOW)!;
    const b3 = bannerFor({ mock: false, error: "HTTP 502", now: NOW + 600_000 }, NOW)!;
    expect(b1.kind).toBe("error");
    expect(b1.text).toContain("08:00:00 UTC");
    expect(b1.text).not.toMatch(/\bago\b/);
    expect(b2.text).toBe(b1.text);
    expect(b3.text).toBe(b1.text);
  });
  it("charts carry a MOCK watermark only in mock mode", () => {
    expect(metricsView(mock, { mock: true })).toContain('class="watermark"');
    expect(metricsView(mock, { mock: false })).not.toContain('class="watermark"');
  });
});

const EVIL = `<script>alert("x")</script>`;
const evilRoom = (sandbox: boolean): RoomView => ({
  ...mock.rooms[0]!,
  room: `${sandbox ? "web:demo.rooms.local/" : "web:evil.example/"}${EVIL}`,
  sandbox,
  recent: [{ claim_id: `clm_${EVIL}`, kind: `add_header${EVIL}` as RoomView["recent"][number]["kind"], state: "active", log_index: 9, promoted_at: NOW - 1000 }],
});

describe("escaping on the room and poison pages", () => {
  it("room page escapes room ids and claim summaries (id, kind) in text and attributes", () => {
    const r = evilRoom(false);
    const html = render(parseRoute(roomHref(r.room)), { ...mock, rooms: [r] }, NOW, { base: `https://gw"><script>` });
    expect(html).toContain("room-id");
    expect(html).not.toContain("<script>");
    expect(html).not.toMatch(/"><script/);
    expect(html).toContain("&lt;script&gt;");
  });
  it("poison page escapes sandbox claim summaries", () => {
    const r = evilRoom(true);
    const html = poisonView({ ...mock, rooms: [r] }, { base: "https://gw" });
    expect(html).toContain("claim-card");
    expect(html).not.toContain("<script>");
    expect(html).toContain("clm_&lt;script&gt;");
  });
  it("overview and metrics escape room ids", () => {
    const s = { ...mock, rooms: [evilRoom(false)] };
    for (const p of ["", "#/metrics", "#/status"]) expect(render(parseRoute(p), s, NOW)).not.toContain("<script>");
  });
});

describe("sealed and public split", () => {
  it("no per-room staged number: the room page never shows the gateway-wide stage count", () => {
    const s = { ...mock, gateway: { ...mock.gateway, counters: { ...mock.gateway.counters, stage_accepted: 4242 } } };
    for (const r of s.rooms) {
      const html = roomView(s, r.room, NOW);
      expect(html).not.toMatch(/4242|4\.2k/);
      expect(html).toContain("staged: sealed");
    }
  });
  it("vault regions hold no claim text", () => {
    const r = evilRoom(true);
    for (const html of [roomView({ ...mock, rooms: [r] }, r.room, NOW), poisonView({ ...mock, rooms: [r] })]) {
      const vaults = html.match(/<(section|div|aside) class="vault[^"]*"[\s\S]*?<\/\1>/g) ?? [];
      expect(vaults.length).toBeGreaterThan(0);
      for (const v of vaults) expect(v).not.toMatch(/clm_|add.header/);
    }
  });
  it("the gateway-wide count shows only with an operator token", () => {
    expect(render({ page: "overview" }, mock, NOW)).toMatch(/<strong class="num">42<\/strong> writes accepted across all rooms/);
    expect(render({ page: "poison" }, mock, NOW)).toContain("writes accepted, all rooms");
    expect(render({ page: "poison" }, { ...mock, gateway: null }, NOW)).toContain("Count: operator only");
  });
  it("proof links are honest: every log link says unchecked", () => {
    const html = roomView(mock, mock.rooms[0]!.room, NOW, { base: "https://gw" });
    const links = html.match(/<a class="proof-link"[^>]*>/g) ?? [];
    expect(links.length).toBe(2);
    for (const l of links) expect(l).toContain('data-proof="unchecked"');
    expect(html).toContain('href="https://gw/v1/log/4"');
    expect(html).not.toContain('data-proof="checked"');
  });
  it("--vault colours appear only under .vault selectors in the dashboard stylesheet", () => {
    const css = stylesCss.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (!/var\(--vault/.test(m[2]!)) continue;
      for (const sel of m[1]!.split(",").map((x: string) => x.trim())) expect(sel).toMatch(/^\.vault(\s|$)/);
    }
  });
  it("renders all @cm/shared FixKinds cleanly", () => {
    const r: RoomView = {
      ...mock.rooms[0]!,
      recent: FIX_KINDS.map((kind, i) => ({
        claim_id: `clm_01TEST0000000000000000000${i}`,
        kind,
        state: "active" as const,
        log_index: i + 1,
        promoted_at: NOW - 1000,
      })),
    };
    const html = roomView({ ...mock, rooms: [r] }, r.room, NOW);
    for (const kind of FIX_KINDS) expect(html).toContain(kind.replace(/_/g, " "));
  });
  it("F8/F9/F14: stylesheet sets pointer-events: none on svg.chart *, keeps .is-stale text at full opacity, and uses --ink-3 on .op-form input", () => {
    expect(stylesCss).toContain("svg.chart * { pointer-events: none; }");
    expect(stylesCss).toMatch(/\.op-form input\s*\{[^}]*border:\s*1px solid var\(--ink-3\)/);
    expect(stylesCss).not.toMatch(/\.is-stale\s*\{[^}]*opacity:/);
    expect(stylesCss).toMatch(/\.is-stale svg\.chart,\s*\.is-stale \.segbar,\s*\.is-stale \.gauge\s*\{\s*opacity:\s*0\.6/);
  });
  it("no third-party URLs in the page shell or styles", () => {
    for (const f of [indexHtml, stylesCss]) expect(f).not.toMatch(/https?:\/\//);
    expect(indexHtml).toContain('<body class="cm-base">');
    expect(indexHtml).toContain('href="ui/index.css"');
    // The operator control is a button + popover; no token ever goes in a URL or a link.
    expect(indexHtml).toContain('popovertarget="op-pop"');
    expect(indexHtml).not.toMatch(/token=/);
  });
});

describe("activity chart keyboard and pointer", () => {
  const times = ["00:00:00", "00:00:05", "00:00:10"];
  const series: LineSeries[] = [
    { name: "Lookups", cls: "s0", values: [10, 1200, 30] },
    { name: "Stage writes", cls: "s1", values: [0, 2, 1] },
  ];
  it("steps with arrows, jumps with Home/End/PageUp/PageDown, clears with Escape, ignores other keys", () => {
    expect(stepCursor(null, "ArrowLeft", 3)).toBe(2);
    expect(stepCursor(null, "ArrowRight", 3)).toBe(0);
    expect(stepCursor(1, "ArrowLeft", 3)).toBe(0);
    expect(stepCursor(0, "ArrowLeft", 3)).toBe(0);
    expect(stepCursor(2, "ArrowRight", 3)).toBe(2);
    expect(stepCursor(1, "Home", 3)).toBe(0);
    expect(stepCursor(0, "End", 3)).toBe(2);
    expect(stepCursor(0, "PageDown", 30)).toBe(10);
    expect(stepCursor(1, "Escape", 3)).toBeNull();
    expect(stepCursor(1, "Tab", 3)).toBeUndefined();
    expect(stepCursor(null, "ArrowLeft", 0)).toBeUndefined();
  });
  it("keyboard steps update the live region text", () => {
    const a = chartKeydown(null, "ArrowLeft", times, series)!;
    expect(a).toEqual({ cursor: 2, live: "00:00:10 (point 3 of 3): Lookups 30, Stage writes 1" });
    const b = chartKeydown(a.cursor, "ArrowLeft", times, series)!;
    expect(b.live).toBe("00:00:05 (point 2 of 3): Lookups 1.2k, Stage writes 2");
    expect(chartKeydown(b.cursor, "Escape", times, series)).toEqual({ cursor: null, live: "Chart cursor cleared" });
    expect(chartKeydown(1, "a", times, series)).toBeNull();
    expect(pointReadout(times, series, 9)).toBe("");
  });
  it("pointer x maps to the nearest point", () => {
    expect(indexAtX(40, 40, 530, 3)).toBe(0);
    expect(indexAtX(290, 40, 530, 3)).toBe(1);
    expect(indexAtX(9999, 40, 530, 3)).toBe(2);
    expect(indexAtX(-5, 40, 530, 3)).toBe(0);
    expect(indexAtX(100, 40, 530, 0)).toBeNull();
  });
  it("the cursor draws a crosshair and a readout; the chart is focusable and described", () => {
    expect(lineChart(times, series, { title: "T", cursor: 1 })).toContain('class="xhair"');
    expect(lineChart(times, series, { title: "T" })).not.toContain("xhair");
    const fig = activityChart(mock, { cursor: 3 });
    expect(fig).toContain('tabindex="0"');
    expect(fig).toContain('aria-describedby="chart-activity-help"');
    expect(fig).toContain("(point 4 of 24)");
    expect(metricsView(mock)).toContain('id="chart-activity-help"');
  });
});

describe("metrics page", () => {
  it("groups counters, shows a gauge and the per-isolate note", () => {
    const html = metricsView(mock);
    for (const g of ["Traffic", "Writes", "Defence"]) expect(html).toContain(`<h3 class="group-h">${g}</h3>`);
    expect(html).toMatch(/role="meter"[^>]*aria-valuenow="93.5"/);
    expect(html).toContain("resets on deploy");
  });
  it("locked state is a padlock that opens the operator popover, never a URL field", () => {
    const html = metricsView(empty);
    expect(html).toContain('class="padlock"');
    expect(html).toContain('popovertarget="op-pop"');
    expect(html).toContain("operator-only");
    expect(html).not.toMatch(/token=|<input/);
  });
});

describe("status and kiosk", () => {
  it("?kiosk=1 forces the status board whatever the hash", () => {
    expect(isKiosk("?kiosk=1")).toBe(true);
    expect(isKiosk("?kiosk=0&mock=1")).toBe(false);
    expect(routeFor("#/metrics", "?mock=1&kiosk=1")).toEqual({ page: "status" });
    expect(routeFor("#/metrics", "?mock=1")).toEqual({ page: "metrics" });
  });
  it("kiosk status has no nav links and big numbers", () => {
    const html = statusView(mock, NOW, { kiosk: true });
    expect(html).toContain("status--kiosk");
    expect(html).not.toMatch(/href="#\//);
    expect(html.match(/stat--big/g)!.length).toBe(3);
  });
  it("health chip comes from reachability only", () => {
    expect(healthOf({ error: null, mock: false })).toEqual({ state: "healthy", label: "Healthy: gateway reachable" });
    expect(healthOf({ error: "timeout", mock: false }).state).toBe("degraded");
    expect(statusView(mock, NOW, { error: "timeout" })).toContain('data-health="degraded"');
    expect(statusView(mock, NOW)).toContain('data-health="healthy"');
  });
  it("Exposed tile pairs colour with a glyph and label", () => {
    const html = render({ page: "overview" }, mock, NOW);
    expect(html).toMatch(/data-tone="good"><div class="stat-value num"><span class="tone-glyph" aria-hidden="true">✓<\/span>0<\/div><div class="stat-label">Exposed: none/);
  });
});
