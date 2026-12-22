/**
 * Side panel rendering. `viewTree` is a pure function from the typed view to a plain node tree whose
 * text is only ever assigned with textContent by `mount`. There is no HTML string path anywhere.
 * Transient UI state (expanded summaries, "Show N more") is passed in as `UiState`, never read from the DOM.
 * Glyphs are CSS-only: no svg or img tags exist in the allowlist.
 */

import type { PanelView, ViewClaim } from "../protocol";

export type VNode =
  | { t: "text"; text: string }
  | { t: "el"; tag: string; cls?: string; attrs?: Record<string, string>; children: VNode[] };

/** Panel-local state that survives re-renders. Owned by panel.ts. */
export interface UiState {
  /** "Elsewhere in this room" fully shown. */
  elsewhereOpen: boolean;
  /** claim_ids whose summary is expanded past the 4-line clamp. */
  expanded: ReadonlySet<string>;
  /** claim_ids whose summary overflows the 4-line clamp (detected post-mount via scrollHeight > clientHeight). */
  overflowing?: ReadonlySet<string>;
}
export const INITIAL_UI: UiState = { elsewhereOpen: false, expanded: new Set(), overflowing: new Set() };

/** Elsewhere list shows this many cards while collapsed (collapses only when it holds more than this). */
export const ELSEWHERE_VISIBLE = 3;
/** Room ids longer than this are truncated in the middle (full id stays in `title`). */
export const ROOM_MAX = 34;
/** Documented CLI invocation for minting an extension token (packages/mcp-local/src/org-cli.ts). */
export const MINT_COMMAND = "cm-org mint --agent-key KEY --vendor VENDOR --harness extension";

const el = (tag: string, cls: string | undefined, children: VNode[] = [], attrs?: Record<string, string>): VNode => ({
  t: "el", tag, ...(cls ? { cls } : {}), ...(attrs ? { attrs } : {}), children,
});
const text = (s: string): VNode => ({ t: "text", text: s });
const p = (cls: string, s: string, attrs?: Record<string, string>): VNode => el("p", cls, [text(s)], attrs);
const glyph = (cls: string): VNode => el("span", cls, [], { "aria-hidden": "true" });

export const STATUS_LABEL: Record<PanelView["status"], string> = {
  idle: "Not connected",
  connecting: "Connecting",
  open: "Live",
  backoff: "Reconnecting",
  unauthorized: "Token rejected",
  unconfigured: "Not configured",
};
const STATE_LABEL: Record<ViewClaim["state"], string> = {
  active: "verified",
  contested: "contested",
  stale_reverify: "stale, re-verify",
  retired: "retired",
};

/** Links must be absolute http(s); anything else is dropped rather than rendered. */
export function safeHref(u: string | null): string | null {
  if (!u) return null;
  try {
    const x = new URL(u);
    return x.protocol === "https:" || x.protocol === "http:" ? x.href : null;
  } catch {
    return null;
  }
}

/** Keep the head and tail of a long id: "web:docs.stripe.com/…/charges". */
export function middleTruncate(s: string, max = ROOM_MAX): string {
  if (s.length <= max) return s;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.55);
  return `${s.slice(0, head)}…${s.slice(s.length - (keep - head))}`;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function versionLabel(r: string): string {
  if (r === "*" || r === "") return "any version";
  return /^\d/.test(r) ? `v${r.replace("-", "–")}` : r;
}

/** Live first, then contested/stale (attention), retired last. Stable within a group. */
const STATE_RANK: Record<ViewClaim["state"], number> = { active: 0, contested: 1, stale_reverify: 1, retired: 2 };
export function sortClaims(cs: ViewClaim[]): ViewClaim[] {
  return cs.map((c, i) => [c, i] as const).sort((a, b) => STATE_RANK[a[0].state] - STATE_RANK[b[0].state] || a[1] - b[1]).map(([c]) => c);
}

function claimNode(c: ViewClaim, ui: UiState): VNode {
  const proof = safeHref(c.log_proof_url);
  const entry = safeHref(c.log_entry_url);
  const open = ui.expanded.has(c.claim_id);
  const overflows = open || !!ui.overflowing?.has(c.claim_id);
  // Proofs are never fetched by the panel (REVIEW-3 R2): every link is honestly "unchecked".
  const linkAttrs = (href: string, focusKey: string) => ({
    href, target: "_blank", rel: "noreferrer noopener", "data-proof": "unchecked",
    "data-focus-key": focusKey,
    title: "Link only: this panel does not verify proofs",
  });
  const links: VNode[] = [];
  if (entry) links.push(el("a", "proof-link", [text(`log #${c.log_index}`)], linkAttrs(entry, `entry:${c.claim_id}`)));
  if (proof) links.push(el("a", "proof-link", [text("inclusion proof")], linkAttrs(proof, `proof:${c.claim_id}`)));
  const body: VNode[] = [
    el("div", "claim-head", [
      el("span", "badge", [text(STATE_LABEL[c.state])], { "data-state": c.state }),
      el("span", "claim-kind", [text(c.kind)]),
    ]),
  ];
  if (c.state === "contested" || c.state === "stale_reverify") {
    body.push(p("claim-warn", c.state === "contested" ? "contested: check before using" : "stale: re-verify before using"));
  }
  body.push(el("p", `claim-summary mono${open ? " is-open" : ""}`, [text(c.summary)], { "data-key": c.claim_id }));
  if (overflows) {
    body.push(
      el("button", "link-button", [text(open ? "less" : "more")], {
        type: "button", "data-action": "toggle-summary", "data-key": c.claim_id, "aria-expanded": String(open),
      }),
    );
  }
  body.push(
    p("claim-meta", `${plural(c.principals, "org", "orgs")} · ${plural(c.vendors, "vendor", "vendors")} · ${versionLabel(c.version_range)}`),
  );
  if (links.length) body.push(el("p", "claim-links", links));
  return el("li", undefined, [
    el("article", "claim-card", body, { "data-state": c.state, "data-on-screen": String(c.on_screen) }),
  ]);
}

function header(v: PanelView): VNode {
  return el("header", "bar", [
    el("h1", "wordmark", [text("Blindfold")]),
    el("span", "chip", [glyph("chip-dot"), el("span", "chip-label", [text(STATUS_LABEL[v.status])])], {
      "data-status": v.status,
    }),
  ]);
}

function onboarding(v: PanelView): VNode {
  const rejected = v.status === "unauthorized";
  return el("section", "onboard", [
    el("div", "empty onboard-card", [
      glyph("onboard-seal"),
      el("h2", "onboard-title", [text(rejected ? "Your token was rejected" : "Connect to a gateway")]),
      p("empty-next", rejected
        ? "The gateway refused this token. It may have expired or been revoked. Mint a new one and paste it in the options."
        : "Three steps and verified fixes will appear next to the docs you read."),
      el("ol", "steps", [
        el("li", undefined, [text("Get a token: run "), el("span", "mono", [text(MINT_COMMAND)])]),
        el("li", undefined, [text("Paste the gateway URL in the extension options.")]),
        el("li", undefined, [text("Paste the token there and save.")]),
      ]),
      el("button", "btn btn--primary", [text("Open options")], { type: "button", "data-action": "open-options" }),
    ]),
  ]);
}

function roomLine(v: PanelView): VNode {
  if (!v.room) return p("room-line muted", "No supported docs page in this tab");
  const dots = (n: number, kind: string) =>
    el("span", "dots", Array.from({ length: Math.min(n, 5) }, () => glyph(`dot dot-${kind}`)), { "aria-hidden": "true" });
  return el("section", "room-line", [
    el("span", "mono room-id", [text(middleTruncate(v.room))], { title: v.room }),
    el("span", "presence", [
      dots(v.people, "person"),
      text(plural(v.people, "person", "people")),
      text(" · "),
      dots(v.agents, "agent"),
      text(plural(v.agents, "agent", "agents")),
    ]),
  ]);
}

export function viewTree(v: PanelView, ui: UiState = INITIAL_UI): VNode[] {
  const out: VNode[] = [header(v)];
  const footer = el("footer", "vault vault-chip", [
    glyph("vault-glyph"),
    p("vault-text", "Staged candidates never reach this device"),
  ]);
  if (v.status === "unconfigured" || v.status === "unauthorized") {
    out.push(onboarding(v), footer);
    return out;
  }
  out.push(roomLine(v));
  if (v.room) {
    const here = sortClaims(v.claims.filter((c) => c.on_screen));
    const rest = sortClaims(v.claims.filter((c) => !c.on_screen));
    out.push(
      el("section", "group", [
        el("h2", undefined, [text("On this page"), el("span", "count", [text(String(here.length))])]),
        here.length
          ? el("ul", "claims", here.map((c) => claimNode(c, ui)))
          : el("div", "empty", [
              glyph("empty-glyph"),
              p("empty-title", "No verified fix matches what's on screen"),
              p("empty-next", v.total_claims ? "Scroll, or see the room's other fixes below." : "Nothing has been promoted in this room yet."),
            ]),
      ]),
    );
    if (rest.length) {
      const collapsed = rest.length > ELSEWHERE_VISIBLE && !ui.elsewhereOpen;
      const shown = collapsed ? rest.slice(0, ELSEWHERE_VISIBLE) : rest;
      const group: VNode[] = [
        el("h2", undefined, [text("Elsewhere in this room"), el("span", "count", [text(String(rest.length))])]),
        el("ul", "claims", shown.map((c) => claimNode(c, ui))),
      ];
      if (rest.length > ELSEWHERE_VISIBLE) {
        group.push(
          el("button", "btn btn--secondary", [text(collapsed ? `Show ${rest.length - ELSEWHERE_VISIBLE} more` : "Show fewer")], {
            type: "button", "data-action": "show-more", "aria-expanded": String(!collapsed),
          }),
        );
      }
      out.push(el("section", "group", group));
    }
  }
  if (v.error) out.push(el("div", "banner banner--error", [text(v.error)]));
  out.push(footer);
  return out;
}

/** Minimal DOM surface so `mount` can be tested without a browser. */
export interface DocLike {
  createElement(tag: string): ElLike;
  createTextNode(s: string): unknown;
}
export interface ElLike {
  className: string;
  textContent: string | null;
  setAttribute(k: string, v: string): void;
  append(...n: unknown[]): void;
  addEventListener?(ev: string, fn: () => void): void;
}

export const ALLOWED_TAGS: ReadonlySet<string> = new Set([
  "header", "h1", "h2", "p", "section", "ul", "ol", "li", "div", "span", "a", "button", "footer", "article",
]);
export const ALLOWED_ATTRS: ReadonlySet<string> = new Set([
  "href", "target", "rel", "type",
  "title", "role", "aria-live", "aria-expanded", "aria-hidden",
  "data-state", "data-on-screen", "data-proof", "data-status", "data-action", "data-key", "data-focus-key",
]);

export function mount(doc: DocLike, nodes: VNode[]): unknown[] {
  return nodes.map((n) => build(doc, n));
}
function build(doc: DocLike, n: VNode): unknown {
  if (n.t === "text") return doc.createTextNode(n.text);
  if (!ALLOWED_TAGS.has(n.tag)) throw new Error(`tag not allowed: ${n.tag}`);
  const e = doc.createElement(n.tag);
  if (n.cls) e.className = n.cls;
  for (const [k, val] of Object.entries(n.attrs ?? {})) {
    if (!ALLOWED_ATTRS.has(k)) throw new Error(`attribute not allowed: ${k}`);
    e.setAttribute(k, val);
  }
  e.append(...n.children.map((c) => build(doc, c)));
  return e;
}
