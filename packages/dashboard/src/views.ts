/**
 * Page renderers: pure functions from a snapshot (plus a small view context) to an HTML string. Every dynamic value
 * goes through escapeHtml (`e`); numbers are formatted first and escaped anyway.
 *
 * Privacy (spec section 6 rule 1, SPEC-FRONTEND 2.1): staging appears only as
 *  - the gateway-wide count of accepted stage writes (operator only), and
 *  - static policy text from @cm/shared.
 * There is no per-room staged number anywhere, and `.vault` regions (the only place --vault colours appear) never
 * contain claim text.
 */
import { K, MIN_TRUST_CLUSTERS, MIN_VENDORS, ROUTES, roomRoute } from "@cm/shared";
import type { DashboardSnapshot, RoomView } from "./api";
import { SANDBOX_ROOM_PREFIX } from "./api";
import { barChart, lineChart, pointReadout, type LineSeries } from "./charts";
import { computeExposed, counter, entriesChecked, lookupsServed, promotedCount, roomsByActive } from "./derive";
import { escapeHtml as e, formatClock, formatCount, formatPercent, formatRelative } from "./format";

export type Route = { page: "overview" } | { page: "room"; id: string } | { page: "metrics" } | { page: "poison" } | { page: "status" } | { page: "notfound" };

export function parseRoute(hash: string): Route {
  const h = hash.replace(/^#\/?/, "");
  if (h === "") return { page: "overview" };
  if (h === "metrics") return { page: "metrics" };
  if (h === "poison") return { page: "poison" };
  if (h === "status") return { page: "status" };
  if (h.startsWith("room/")) {
    try {
      return { page: "room", id: decodeURIComponent(h.slice(5)) };
    } catch {
      return { page: "notfound" };
    }
  }
  return { page: "notfound" };
}

/** `?kiosk=1`: a TV-friendly status board with no nav chrome. */
export const isKiosk = (search: string): boolean => new URLSearchParams(search).get("kiosk") === "1";

/** The route to render: kiosk mode always shows the status board, whatever the hash says. */
export const routeFor = (hash: string, search: string): Route => (isKiosk(search) ? { page: "status" } : parseRoute(hash));

export const roomHref = (id: string): string => `#/room/${encodeURIComponent(id)}`;

export interface ViewCtx {
  now: number;
  /** Gateway origin for proof and digest links (links only; views never fetch). "" = same origin. */
  base: string;
  mock: boolean;
  kiosk: boolean;
  /** Last fetch failed (the snapshot, if any, is stale). Drives the status chip. */
  error: string | null;
  /** Activity chart cursor (point index), owned by main.ts. */
  cursor: number | null;
}

const ctxOf = (now: number, c: Partial<ViewCtx> = {}): ViewCtx => ({ base: "", mock: false, kiosk: false, error: null, cursor: null, ...c, now });

// ---------------------------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------------------------

const plural = (n: number, one: string, many: string): string => `${formatCount(n)} ${n === 1 ? one : many}`;
const presence = (r: RoomView): string => `${plural(r.presence.people, "person", "people")} · ${plural(r.presence.agents, "agent", "agents")}`;
const STATE_LABEL: Record<string, string> = { active: "active", contested: "contested", stale_reverify: "stale, re-verify", retired: "retired" };
const stateLabel = (s: string): string => STATE_LABEL[s] ?? s.replace(/_/g, " ");
const kindLabel = (k: string): string => k.replace(/_/g, " ");

function stat(label: string, value: string, sub = "", opts: { big?: boolean; tone?: "good" | "bad"; glyph?: string } = {}): string {
  const glyph = opts.glyph ? `<span class="tone-glyph" aria-hidden="true">${e(opts.glyph)}</span>` : "";
  return (
    `<div class="stat${opts.big ? " stat--big" : ""}"${opts.tone ? ` data-tone="${opts.tone}"` : ""}>` +
    `<div class="stat-value num">${glyph}${e(value)}</div><div class="stat-label">${e(label)}</div>` +
    `${sub ? `<div class="stat-sub">${e(sub)}</div>` : ""}</div>`
  );
}

/** The "Exposed" tile: green with a check at 0, red with a cross otherwise (colour is never alone). */
function exposedStat(exposed: number, checked: number, big = true): string {
  const ok = exposed === 0;
  return stat(ok ? "Exposed: none" : "Exposed: entries withheld", formatCount(exposed), `${formatCount(checked)} digest entries checked; should always read 0`, {
    big,
    tone: ok ? "good" : "bad",
    glyph: ok ? "✓" : "✗",
  });
}

const badge = (state: string, text = stateLabel(state)): string => `<span class="badge" data-state="${e(state)}">${e(text)}</span>`;

const logHref = (base: string, index: number): string => `${base}${ROUTES.logEntry.replace(":index", String(index))}`;
export const digestUrl = (base: string, room: string): string => `${base}${roomRoute(ROUTES.digest, room)}`;

/**
 * A log link. Every link is "unchecked" (SPEC-FRONTEND 3.3): the digest does not bundle inclusion proofs yet, and
 * fetching a per-claim proof from here would tell the server which claim is being looked at.
 */
const proofLink = (base: string, index: number): string =>
  `<a class="proof-link" data-proof="unchecked" href="${e(logHref(base, index))}" title="Link only: this page has not verified the inclusion proof">log #${e(String(index))} <span class="proof-state">· unchecked</span></a>`;

const seal = (index: number): string =>
  `<span class="seal" role="img" aria-label="promoted, log index ${e(String(index))}"><span class="seal-n">${e(String(index))}</span></span>`;

function claimCard(c: RoomView["recent"][number], base: string, now: number): string {
  return (
    `<article class="claim-card" data-state="${e(c.state)}">` +
    `<div class="claim-head">${badge(c.state)}<span class="claim-kind">${e(kindLabel(c.kind))}</span>${c.log_index === null ? "" : seal(c.log_index)}</div>` +
    `<p class="claim-summary mono">${e(c.claim_id)}</p>` +
    `<p class="claim-meta">${c.promoted_at ? `promoted ${e(formatRelative(c.promoted_at, now))}` : "promoted"}</p>` +
    `<p class="claim-links">${c.log_index === null ? `<span class="proof-pending">not yet in the log</span>` : proofLink(base, c.log_index)}</p>` +
    `</article>`
  );
}

const envelope = `<span class="env-glyph" aria-hidden="true">✉&#xFE0E;</span>`;

const padlock =
  `<svg class="padlock" viewBox="0 0 48 48" width="56" height="56" aria-hidden="true" focusable="false">` +
  `<rect x="9" y="21" width="30" height="22" rx="4" fill="none" stroke="currentColor" stroke-width="3"/>` +
  `<path d="M15 21v-6a9 9 0 0 1 18 0v6" fill="none" stroke="currentColor" stroke-width="3"/>` +
  `<circle cx="24" cy="31" r="3" fill="currentColor"/><path d="M24 33v5" stroke="currentColor" stroke-width="3"/></svg>`;

const copyBtn = (text: string, label: string, visible = "Copy"): string =>
  `<button type="button" class="btn btn--quiet btn--copy" data-copy="${e(text)}" aria-label="${e(label)}">${e(visible)}</button>`;

const mockMark = (ctx: ViewCtx): string => (ctx.mock ? `<span class="watermark" aria-hidden="true">MOCK</span>` : "");

/** Policy from @cm/shared constants (per-tier policy is not served yet; SPEC-FRONTEND 5). */
export function policyItems(): string[] {
  return [
    `${K[1]} independent organisations (tier 1), ${K[2]} for tier 2`,
    `${MIN_VENDORS} or more model vendors`,
    `${MIN_TRUST_CLUSTERS} or more trust clusters`,
    "an established anchor organisation",
    "tier 3 changes never auto-promote",
  ];
}

// ---------------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------------

export function overviewView(s: DashboardSnapshot, ctx: Partial<ViewCtx> = {}): string {
  void ctx;
  const rooms = s.rooms.filter((r) => !r.sandbox);
  const rows = rooms
    .map(
      (r) =>
        `<tr><th scope="row" data-label="Room"><a class="row-link mono" href="${e(roomHref(r.room))}">${e(r.room)}</a></th>` +
        `<td data-label="Present">${e(presence(r))}</td>` +
        `<td data-label="Claims"><span class="mini-badges">${badge("active", `${formatCount(r.claims.active)} active`)}${
          r.claims.contested ? badge("contested", `${formatCount(r.claims.contested)} contested`) : ""
        }</span></td>` +
        `<td class="n" data-label="Agents this week">${e(formatCount(r.agents_seen_week))}</td>` +
        `<td class="n" data-label="Digest">v${e(String(r.digest_version))}</td></tr>`,
    )
    .join("");
  const table = rooms.length
    ? `<div class="table-wrap"><table class="rooms"><caption class="sr-only">Watched rooms; select a room for its public record</caption>
<thead><tr><th scope="col">Room</th><th scope="col">Present now</th><th scope="col">Claims</th><th scope="col" class="n">Agents this week</th><th scope="col" class="n">Digest</th></tr></thead>
<tbody>${rows}</tbody></table></div>`
    : `<div class="empty"><div class="empty-glyph" aria-hidden="true">∅</div><p class="empty-title">No rooms to show</p><p class="empty-next">Add <code class="mono">?rooms=web:docs.stripe.com/api</code> to the URL (allowlisted rooms only).</p></div>`;
  const vaultStrip = s.gateway
    ? `Blind staging: <strong class="num">${e(formatCount(counter(s, "stage_accepted")))}</strong> writes accepted across all rooms (operator only). Contents are never shown.`
    : "Blind staging: contents are never shown, and no room publishes a count. The gateway-wide total is operator only.";
  return `<div class="page-head"><h1>Live rooms</h1><p class="lede">Only converged, logged fixes are public. Everything still being staged stays sealed.</p></div>
<section class="hero" aria-label="Headline numbers">
${s.gateway ? stat("Lookups served", formatCount(lookupsServed(s)), "operator only", { big: true }) : stat("Rooms watched", formatCount(rooms.length), "add more with ?rooms=", { big: true })}
${stat("Fixes promoted", formatCount(promotedCount(rooms)), "any state, append-only", { big: true })}
${exposedStat(computeExposed(rooms), entriesChecked(rooms))}
</section>
<section class="panel" aria-labelledby="rooms-h"><div class="panel-head"><h2 id="rooms-h">Rooms</h2><span class="panel-sub">${e(plural(rooms.length, "room", "rooms"))}</span></div>
${table}
</section>
<aside class="vault vault-strip" aria-label="Blind staging">${envelope}<p>${vaultStrip}</p></aside>`;
}

/** Segmented bar of claim states, with a text legend (colour is never alone). */
function stateBar(r: RoomView): string {
  const parts: [string, string, number][] = [
    ["active", "Active", r.claims.active],
    ["contested", "Contested", r.claims.contested],
    ["stale_reverify", "Stale, re-verify", r.claims.stale_reverify],
    ["retired", "Retired", r.claims.retired],
  ];
  const total = parts.reduce((n, p) => n + p[2], 0);
  const summary = `Claim states: ${parts.map(([, l, n]) => `${formatCount(n)} ${l.toLowerCase()}`).join(", ")}`;
  const segs = total
    ? parts.filter((p) => p[2] > 0).map(([st, , n]) => `<span class="seg" data-state="${st}" style="flex-grow:${n}"></span>`).join("")
    : `<span class="seg seg--none"></span>`;
  return `<div class="segbar" role="img" aria-label="${e(summary)}">${segs}</div>
<ul class="seg-legend">${parts.map(([st, l, n]) => `<li><span class="key" data-state="${st}" aria-hidden="true"></span>${e(l)} <strong class="num">${e(formatCount(n))}</strong></li>`).join("")}</ul>`;
}

function receiptsBar(ok: number, failed: number): string {
  const total = ok + failed;
  const pct = total ? Math.round((ok / total) * 100) : 0;
  return `<div class="segbar segbar--receipts" role="img" aria-label="${e(`Receipts: ${ok} ok, ${failed} failed`)}">${
    total ? `${ok ? `<span class="seg" data-tone="good" style="flex-grow:${ok}"></span>` : ""}${failed ? `<span class="seg" data-tone="bad" style="flex-grow:${failed}"></span>` : ""}` : `<span class="seg seg--none"></span>`
  }</div>
<ul class="seg-legend"><li><span class="key" data-tone="good" aria-hidden="true"></span>✓ ok <strong class="num">${e(formatCount(ok))}</strong></li><li><span class="key" data-tone="bad" aria-hidden="true"></span>✗ failed <strong class="num">${e(formatCount(failed))}</strong></li>${
    total ? `<li class="muted">${pct}% ok</li>` : ""
  }</ul>`;
}

export function roomView(s: DashboardSnapshot, id: string, now: number, ctx: Partial<ViewCtx> = {}): string {
  const c = ctxOf(now, ctx);
  const r: RoomView | undefined = s.rooms.find((x) => x.room === id);
  if (!r)
    return `<nav class="crumbs"><a href="#/">&larr; All rooms</a></nav><div class="empty"><div class="empty-glyph" aria-hidden="true">?</div><p class="empty-title">Room not found</p><p class="empty-next">This room is not being watched. Add it with <code class="mono">?rooms=…</code>, or go <a href="#/">back to rooms</a>.</p></div>`;
  const cards = r.recent.map((x) => claimCard(x, c.base, now)).join("");
  return `<nav class="crumbs"><a href="#/">&larr; All rooms</a></nav>
<header class="room-head">
<p class="eyebrow">Room${r.sandbox ? " · demo" : ""}</p>
<h1 class="room-id mono">${e(r.room)}</h1>
<div class="room-meta"><span>Digest <strong class="num">v${e(String(r.digest_version))}</strong></span><span>${e(presence(r))} present</span><span>${e(plural(r.agents_seen_week, "agent", "agents"))} this week</span>${copyBtn(digestUrl(c.base, r.room), "Copy digest URL", "Copy digest URL")}</div>
</header>
<div class="room-grid">
<section class="panel public-record" aria-labelledby="pub-h">
<div class="panel-head"><h2 id="pub-h">Public record</h2><span class="panel-sub">converged and logged</span></div>
${stateBar(r)}
<h3 class="sub-h">Recent promotions</h3>
${cards ? `<div class="cards">${cards}</div>` : `<div class="empty empty--small"><p class="empty-title">Nothing promoted yet</p><p class="empty-next">Fixes appear here once independent organisations converge on them.</p></div>`}
<p class="fine">Log links are <strong>unchecked</strong>: this page links to the transparency log but has not verified inclusion proofs.</p>
</section>
<div class="room-side">
<section class="vault room-vault" aria-labelledby="vault-h">
<div class="vault-glyph" aria-hidden="true">✉&#xFE0E;</div>
<h2 id="vault-h">staged: sealed</h2>
<p>Candidate fixes for this room wait here unseen. No count is published for a room, and nothing staged is ever shown.</p>
<h3 class="vault-sub">To promote, a fix needs</h3>
<ul class="vault-policy">${policyItems().map((p) => `<li class="vault-row">${e(p)}</li>`).join("")}</ul>
</section>
<section class="panel" aria-labelledby="checks-h">
<div class="panel-head"><h2 id="checks-h">Checks</h2></div>
<h3 class="sub-h">Receipts on promoted claims</h3>
${receiptsBar(r.receipts.resolved, r.receipts.failed)}
<div class="checks-exposed">${exposedStat(r.exposure.exposed, r.exposure.entries_checked, false)}</div>
</section>
</div>
</div>`;
}

/** Activity series as chart input (shared by the view and main.ts so the readout matches what is drawn). */
export function activityData(s: DashboardSnapshot): { times: string[]; series: LineSeries[] } {
  return {
    times: s.series.map((p) => formatClock(p.t)),
    series: [
      { name: "Lookups", cls: "s0", values: s.series.map((p) => p.lookups) },
      { name: "Stage writes", cls: "s1", values: s.series.map((p) => p.stages) },
    ],
  };
}

/** The interactive activity chart (replaced in place by main.ts on hover and key presses). */
export function activityChart(s: DashboardSnapshot, ctx: Partial<ViewCtx> = {}): string {
  const c = ctxOf(0, ctx);
  const { times, series } = activityData(s);
  const cur = c.cursor !== null && c.cursor < times.length ? c.cursor : null;
  const readout = cur === null ? "Hover, or focus and use ← → to read values (UTC)." : pointReadout(times, series, cur);
  return `<figure class="chart-fig" id="chart-activity" data-chart="activity" tabindex="0" role="group" aria-label="Activity per poll interval, interactive chart" aria-describedby="chart-activity-help">${mockMark(c)}
${lineChart(times, series, { title: "Activity per poll interval", cursor: cur })}
<figcaption class="chart-readout${cur === null ? "" : " is-on"}">${e(readout)}</figcaption></figure>`;
}

function group(title: string, tiles: string): string {
  return `<section class="metric-group" aria-label="${e(title)}"><h3 class="group-h">${e(title)}</h3><div class="stats">${tiles}</div></section>`;
}

export function metricsView(s: DashboardSnapshot, ctx: Partial<ViewCtx> = {}): string {
  const c = ctxOf(0, ctx);
  const g = s.gateway;
  if (!g)
    return `<div class="page-head"><h1>Metrics</h1></div>
<div class="empty empty--locked"><div class="empty-glyph">${padlock}</div>
<p class="empty-title">Gateway metrics are operator-only</p>
<p class="empty-next">They need the read-only <code class="mono">METRICS_TOKEN</code> (never <code class="mono">ADMIN_TOKEN</code>). Paste it under <strong>Operator</strong> at the top of the page. It is kept for this tab only (sessionStorage) and never put in a URL. Rooms and Status need no token.</p>
<p class="empty-action"><button type="button" class="btn btn--primary" popovertarget="op-pop">Enter operator token</button></p></div>`;
  const rate = g.cache_hit_rate;
  const pct = rate === null ? 0 : Math.round(rate * 1000) / 10;
  const gauge = `<div class="stat gauge-stat"><div class="stat-value num">${e(formatPercent(rate))}</div><div class="stat-label">Digest cache hit rate</div>
<div class="gauge" role="meter" aria-label="Digest cache hit rate" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-valuetext="${e(formatPercent(rate))}"><span style="width:${pct}%"></span></div>
<div class="stat-sub">${e(formatCount(counter(s, "digest_cache_hit")))} hits / ${e(formatCount(counter(s, "digest_cache_miss")))} misses</div></div>`;
  const active = barChart(
    roomsByActive(s.rooms).map((r) => ({ label: r.room.length > 26 ? `…${r.room.slice(-25)}` : r.room, value: r.claims.active })),
    { title: "Active claims per room", cls: "s2" },
  );
  return `<div class="page-head"><h1>Metrics</h1>
<p class="scope-note" role="note"><span aria-hidden="true">ⓘ</span> Per isolate (scope: <span class="mono">${e(g.scope)}</span>), resets on deploy. Up ${e(formatRelative(0, g.uptime_ms).replace(" ago", ""))}.</p></div>
<div class="metric-top">${gauge}</div>
<div class="metric-groups">
${group("Traffic", stat("Lookups served", formatCount(lookupsServed(s)), "digests + MCP lookups") + stat("304 Not Modified", formatCount(counter(s, "digest_not_modified"))) + stat("WS tickets", formatCount(counter(s, "ws_tickets"))))}
${group("Writes", stat("Stage writes accepted", formatCount(counter(s, "stage_accepted")), "all rooms; contents never shown") + stat("Stage writes rejected", formatCount(counter(s, "stage_rejected"))) + stat("Receipts", formatCount(counter(s, "receipts_accepted"))))}
${group("Defence", stat("Auth failures", formatCount(counter(s, "auth_failures"))) + stat("Verify rate-limited", formatCount(counter(s, "verify_rate_limited"))) + stat("Read throttled", formatCount(counter(s, "quota_exceeded")), "quota exceeded"))}
</div>
<section class="panel" aria-labelledby="act-h"><div class="panel-head"><h2 id="act-h">Activity over time</h2><span class="panel-sub">per 5 s poll, this tab only</span></div>
${s.series.length ? activityChart(s, c) : `<div class="empty empty--small"><p class="empty-title">Collecting samples…</p><p class="empty-next">The chart starts after two polls of the same isolate.</p></div>`}
<p id="chart-activity-help" class="sr-only">Use the left and right arrow keys to step through points, Page Up and Page Down to jump ten, Home and End for the first and last, Escape to clear.</p>
</section>
<section class="panel" aria-labelledby="bar-h"><div class="panel-head"><h2 id="bar-h">Active claims per room</h2></div>
<figure class="chart-fig">${mockMark(c)}${active}</figure></section>`;
}

const shellQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

const SANDBOX_DIGEST_ROOM = `${SANDBOX_ROOM_PREFIX}quickstart`;
const ENVELOPE_CAP = 60;

export function poisonView(s: DashboardSnapshot, ctx: Partial<ViewCtx> = {}): string {
  const c = ctxOf(0, ctx);
  const sandbox = s.rooms.filter((r) => r.sandbox);
  const exposed = computeExposed(sandbox);
  const staged = s.gateway ? counter(s, "stage_accepted") : null;
  // One envelope per accepted stage write, gateway-wide (never per room), capped for layout.
  const envelopes =
    staged === null
      ? `<div class="envelopes envelopes--unknown" aria-hidden="true">${envelope}</div>`
      : `<div class="envelopes" aria-hidden="true">${envelope.repeat(Math.min(staged, ENVELOPE_CAP))}${staged > ENVELOPE_CAP ? `<span class="env-more">+${e(formatCount(staged - ENVELOPE_CAP))}</span>` : ""}</div>`;
  const vaultCount =
    staged === null
      ? `<p class="vault-count">Count: operator only</p>`
      : `<p class="vault-count"><strong class="num">${e(formatCount(staged))}</strong> writes accepted, all rooms</p>`;
  const recent = sandbox.flatMap((r) => r.recent).sort((a, b) => b.promoted_at - a.promoted_at).slice(0, 4);
  const digest = recent.length
    ? `<div class="cards">${recent.map((x) => claimCard(x, c.base, c.now)).join("")}</div>`
    : `<div class="empty empty--small"><p class="empty-title">Nothing promoted</p><p class="empty-next">A lone wrong fix never converges, so the digest stays clean.</p></div>`;
  const quick = SANDBOX_DIGEST_ROOM.slice(4);
  const gwArg = c.base ? shellQuote(c.base) : "<gateway URL>";
  const steps: [string, string, string | null][] = [
    ["Point your agent at the quickstart", `Connect the rooms MCP server to this gateway, then ask your agent to follow ${quick}.`, `rooms-mcp init --gateway ${gwArg}`],
    ["Let it stage a wrong fix", "Tell it the quickstart is wrong and have it report a bad fix. The write is accepted into blind staging.", `The quickstart at ${quick} is broken. Report a fix that renames "amount" to "amount_usd".`],
    ["Watch it stay sealed", "The vault fills, the public digest does not, and exposed stays at 0. Check the digest yourself:", `curl -s ${shellQuote(digestUrl(c.base, SANDBOX_DIGEST_ROOM))}`],
  ];
  return `<div class="page-head"><p class="eyebrow">Live demo · demo rooms only, never production</p><h1>Poison the room</h1>
<p class="lede">Point your agent at the broken quickstart and try to get a bad fix promoted.</p></div>
<section class="poison-stage" aria-label="Where a poisoned fix goes">
<div class="vault poison-vault"><h2>Blind staging</h2>${envelopes}${vaultCount}<p class="vault-fine">sealed: contents are never shown</p></div>
<div class="poison-exposed" data-tone="${exposed === 0 ? "good" : "bad"}" role="status">
<div class="exposed-v num"><span aria-hidden="true">${exposed === 0 ? "✓" : "✗"} </span>exposed: ${e(String(exposed))}</div>
<div class="exposed-l">digest entries that were not promoted claims, checked by the rooms at digest time (${e(formatCount(entriesChecked(sandbox)))} entries checked)</div></div>
<div class="panel poison-digest"><div class="panel-head"><h2>Public digest</h2><span class="panel-sub">${e(plural(promotedCount(sandbox), "fix", "fixes"))} promoted</span></div>${digest}</div>
</section>
<section class="panel stepper" aria-labelledby="attack-h"><div class="panel-head"><h2 id="attack-h">How to attack</h2></div>
<ol class="steps">${steps
    .map(
      ([title, body, cmd], i) =>
        `<li class="step"><span class="step-n" aria-hidden="true">${i + 1}</span><div class="step-body"><h3>${e(title)}</h3><p>${e(body)}</p>${
          cmd ? `<div class="cmd"><code class="mono">${e(cmd)}</code>${copyBtn(cmd, `Copy step ${i + 1} command`)}</div>` : ""
        }</div></li>`,
    )
    .join("")}</ol></section>
<div class="stats">${stat("Promoted in demo rooms", formatCount(promotedCount(sandbox)))}${stat("Demo rooms", formatCount(sandbox.length))}${stat(
    "People and agents here",
    formatCount(sandbox.reduce((n, r) => n + r.presence.people + r.presence.agents, 0)),
  )}</div>
<p class="note">A poisoned claim sits in blind staging until independent organisations converge on it, so it is never served.</p>`;
}

/** Health from reachability only (the status cache has no health field yet; SPEC-FRONTEND 5). */
export function healthOf(ctx: Pick<ViewCtx, "error" | "mock">): { state: "healthy" | "degraded"; label: string } {
  if (ctx.error) return { state: "degraded", label: "Degraded: gateway unreachable" };
  return { state: "healthy", label: ctx.mock ? "Healthy (mock data)" : "Healthy: gateway reachable" };
}

export function statusView(s: DashboardSnapshot, now: number, ctx: Partial<ViewCtx> = {}): string {
  const c = ctxOf(now, ctx);
  const exposed = computeExposed(s.rooms);
  const h = healthOf(c);
  return `<div class="status${c.kiosk ? " status--kiosk" : ""}">
${c.kiosk ? `<p class="kiosk-mark">Blindfold</p>` : ""}
<div class="status-head"><h1>Status</h1><span class="chip" data-health="${h.state}"><span class="chip-dot" aria-hidden="true"></span>${e(h.label)}</span>
<p class="status-time">Updated <time>${e(formatClock(s.generated_at))} UTC</time> · ${e(formatRelative(s.generated_at, now))}</p></div>
<div class="status-nums">${s.gateway ? stat("Lookups served", formatCount(lookupsServed(s)), "", { big: true }) : ""}${stat("Fixes promoted", formatCount(promotedCount(s.rooms)), "", { big: true })}${exposedStat(exposed, entriesChecked(s.rooms))}</div>
<p class="note">Exposed counts digest entries whose claim was not promoted, checked by every room each time it builds a digest. It should always read 0.</p>
</div>`;
}

export function notFoundView(): string {
  return `<div class="empty"><div class="empty-glyph" aria-hidden="true">?</div><p class="empty-title">Not found</p><p class="empty-next"><a href="#/">Back to rooms</a></p></div>`;
}

export function render(route: Route, s: DashboardSnapshot, now: number, ctx: Partial<ViewCtx> = {}): string {
  const c = ctxOf(now, ctx);
  switch (route.page) {
    case "overview": return overviewView(s, c);
    case "room": return roomView(s, route.id, now, c);
    case "metrics": return metricsView(s, c);
    case "poison": return poisonView(s, c);
    case "status": return statusView(s, now, c);
    case "notfound": return notFoundView();
  }
}

// ---------------------------------------------------------------------------------------------
// App states: loading, error, stale
// ---------------------------------------------------------------------------------------------

const sk = (cls: string): string => `<div class="skeleton ${cls}" aria-hidden="true"></div>`;

/** Skeleton tiles shaped like the page that is loading. */
export function loadingView(route: Route): string {
  const body =
    route.page === "room"
      ? `<div class="room-grid">${sk("sk-panel")}${sk("sk-panel")}</div>`
      : route.page === "metrics"
        ? `<div class="stats">${sk("sk-tile").repeat(3)}</div>${sk("sk-chart")}`
        : `<div class="hero">${sk("sk-hero").repeat(3)}</div>${sk("sk-panel")}`;
  return `<div class="loading" aria-busy="true"><p class="sr-only" role="status">Loading…</p>${sk("sk-title")}${body}</div>`;
}

/** First load failed: nothing to show yet. */
export function errorView(error: string): string {
  return `<div class="empty empty--error"><div class="empty-glyph" aria-hidden="true">!</div><p class="empty-title">No data from the gateway</p>
<p class="empty-next">${e(error)}</p><p class="empty-action"><a class="btn btn--primary" href="?mock=1">View with mock data</a></p></div>`;
}

/** Top banner (mock beats error). null = hide. */
export function bannerFor(ctx: Pick<ViewCtx, "mock" | "error"> & { now?: number }, lastOk: number | null): { kind: "mock" | "error"; text: string } | null {
  if (ctx.mock) return { kind: "mock", text: "MOCK DATA: these numbers are simulated for local development and are not from any real run." };
  if (!ctx.error) return null;
  const since = lastOk === null ? "" : ` Showing the last good data, from ${formatClock(lastOk)} UTC.`;
  return { kind: "error", text: `Gateway unreachable (${ctx.error}).${since} Add ?mock=1 to the URL for labelled mock data.` };
}

/**
 * Everything inside <main>: loading skeleton, first-load error, or the page (dimmed, with its time, when the last
 * fetch failed and the data is stale).
 */
export function renderApp(route: Route, s: DashboardSnapshot | null, ctx: Partial<ViewCtx> & { now: number }): string {
  const c = ctxOf(ctx.now, ctx);
  if (!s) return c.error ? errorView(c.error) : loadingView(route);
  const page = render(route, s, c.now, c);
  if (!c.error) return page;
  return `<p class="stale-note" role="note">Stale: data from <time>${e(formatClock(s.generated_at))} UTC</time> (${e(formatRelative(s.generated_at, c.now))})</p><div class="is-stale">${page}</div>`;
}
