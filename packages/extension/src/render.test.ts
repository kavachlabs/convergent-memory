import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { describeFix, parseDigest, parseEntry } from "./digest";
import { entry } from "./testutil";
import type { PanelView, ViewClaim } from "./protocol";
import { ALLOWED_ATTRS, ALLOWED_TAGS, mount, safeHref, viewTree, middleTruncate, MINT_COMMAND, type DocLike, type UiState, type VNode } from "./panel/render";
import { mountPanel, type PanelPort } from "./panel/panel";
import { badgeText } from "./badge";
import { testGateway } from "./gatewayTest";

const claim = (o: Partial<ViewClaim> = {}): ViewClaim => ({
  claim_id: "clm_1", summary: "s", kind: "rename_param", state: "active", principals: 3, vendors: 2, version_range: "*",
  on_screen: true, log_index: 4, log_entry_url: "https://gw/v1/log/4", log_proof_url: "https://gw/v1/log/proof?claim=clm_1", ...o,
});
const view = (o: Partial<PanelView> = {}): PanelView => ({
  type: "view", room: "web:docs.x/y", status: "open", people: 2, agents: 1, total_claims: 1, digest_version: 3,
  claims: [claim()], error: null, ...o,
});

function texts(nodes: VNode[]): string[] {
  const out: string[] = [];
  const w = (n: VNode) => (n.t === "text" ? out.push(n.text) : n.children.forEach(w));
  nodes.forEach(w);
  return out;
}

describe("digest sanitising", () => {
  it("drops entries with markup or malformed fields", () => {
    expect(parseEntry(entry())).not.toBeNull();
    expect(parseEntry(entry({ fix: { symbol: "<img src=x onerror=alert(1)>", from: "a", to: "b" } }))).toBeNull();
    expect(parseEntry(entry({ kind: "exec_step" }))).toBeNull();
    expect(parseEntry(entry({ state: "staged" }))).toBeNull();
    expect(parseEntry(entry({ section_hash: "zz" }))).toBeNull();
    const d = parseDigest({ room: "web:a/b", digest_version: 1, generated_at: 1, claims: [entry(), entry({ kind: "nope" }), 5] });
    expect(d?.claims.length).toBe(1);
    expect(parseDigest({ room: "web:a/b" })).toBeNull();
  });

  it("parses and formats remove_param, rename_symbol, and move_import claims", () => {
    const rem = parseEntry(entry({ kind: "remove_param", fix: { symbol: "POST /v1/messages", param: "temperature" } }));
    expect(rem).not.toBeNull();
    expect(describeFix(rem!)).toBe("POST /v1/messages: remove temperature");

    const ren = parseEntry(entry({ kind: "rename_symbol", fix: { from: "client.old", to: "client.new" } }));
    expect(ren).not.toBeNull();
    expect(describeFix(ren!)).toBe("rename client.old to client.new");

    const mov = parseEntry(entry({ kind: "move_import", fix: { name: "Client", from_module: "pkg/a", to_module: "pkg/b" } }));
    expect(mov).not.toBeNull();
    expect(describeFix(mov!)).toBe("Client: move import from pkg/a to pkg/b");

    const ma = parseEntry(entry({ kind: "make_async", risk_tier: 2, fix: { symbol: "cookies", await_call: true } }));
    expect(ma).not.toBeNull();
    expect(describeFix(ma!)).toBe("cookies: await calls (now asynchronous)");

    const rc = parseEntry(entry({ kind: "replace_chain", risk_tier: 2, fix: { from_symbol: "z.string.email", to_symbol: "z.email" } }));
    expect(rc).not.toBeNull();
    expect(describeFix(rc!)).toBe("replace z.string.email with z.email");

    const mrf = parseEntry(
      entry({
        kind: "move_response_field",
        risk_tier: 2,
        fix: { symbol: "client.responses.create", from_path: "choices.0.text", to_path: "output_text" },
      }),
    );
    expect(mrf).not.toBeNull();
    expect(describeFix(mrf!)).toBe("client.responses.create: read output_text instead of choices.0.text");

    const sigA = "a".repeat(64);
    const sigB = "b".repeat(64);
    const multiSig = parseEntry(entry({ error_sig: sigA, error_sigs: [sigA, sigB] }));
    expect(multiSig?.error_sigs).toEqual([sigA, sigB]);
    expect(parseEntry(entry({ error_sig: sigA, error_sigs: [sigB] }))).toBeNull();

    const withExit = parseEntry(entry({ evidence: { before_status: 500, after_status: 200, before_exit_code: 2, after_exit_code: 0 } }));
    expect(withExit?.evidence).toEqual({ before_status: 500, after_status: 200, before_exit_code: 2, after_exit_code: 0 });
    expect(parseEntry(entry({ evidence: { before_status: 500, after_status: 200, before_exit_code: 999 } }))).toBeNull();
  });
});

describe("rendering", () => {
  it("renders hostile strings only as text nodes", () => {
    const evil = '<script>alert(1)</script>';
    const tree = viewTree(view({ room: evil, claims: [claim({ summary: evil, version_range: evil })] }));
    expect(texts(tree).some((t) => t.includes(evil))).toBe(true);
    const tags: string[] = [];
    const w = (n: VNode) => n.t === "el" && (tags.push(n.tag), n.children.forEach(w));
    tree.forEach(w);
    expect(tags).not.toContain("script");
  });

  it("mount uses text nodes and never touches innerHTML", () => {
    const created: { tag: string; attrs: Record<string, string>; kids: unknown[] }[] = [];
    const doc: DocLike = {
      createTextNode: (s) => ({ text: s }),
      createElement: (tag: string) => {
        const rec = { tag, attrs: {} as Record<string, string>, kids: [] as unknown[] };
        created.push(rec);
        return {
          className: "", textContent: null,
          setAttribute: (k: string, v: string) => void (rec.attrs[k] = v),
          append: (...n: unknown[]) => void rec.kids.push(...n),
          get innerHTML(): string { throw new Error("innerHTML read"); },
          set innerHTML(_v: string) { throw new Error("innerHTML write"); },
        } as never;
      },
    };
    const evil = '"><img src=x onerror=alert(1)>';
    mount(doc, viewTree(view({ claims: [claim({ summary: evil })] })));
    expect(created.some((c) => c.tag === "img")).toBe(false);
  });

  it("only emits http(s) links", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,x")).toBeNull();
    expect(safeHref("https://gw/v1/log/4")).toBe("https://gw/v1/log/4");
    const t = JSON.stringify(viewTree(view({ claims: [claim({ log_entry_url: "javascript:alert(1)", log_proof_url: null })] })));
    expect(t).not.toContain("javascript:");
  });

  it("shows presence, states, log link and honesty line", () => {
    const t = viewTree(view({
      claims: [claim(), claim({ claim_id: "clm_2", state: "contested", on_screen: false }), claim({ claim_id: "clm_3", state: "retired", on_screen: false })],
    }));
    const all = texts(t).join("|");
    expect(all).toContain("2 people");
    expect(all).toContain("1 agent");
    expect(all).toContain("contested");
    expect(all).toContain("retired");
    expect(all).toContain("log #4");
    expect(all).toContain("Staged candidates never reach this device");
    expect(all).not.toContain("exposed 0");
  });

  it("prompts for options when unconfigured", () => {
    const all = texts(viewTree(view({ status: "unconfigured", claims: [] }))).join("|");
    expect(all).toContain("Open options");
  });
});

const walk = (nodes: VNode[], f: (n: Extract<VNode, { t: "el" }>) => void) => {
  const w = (n: VNode) => n.t === "el" && (f(n), n.children.forEach(w));
  nodes.forEach(w);
};
const find = (nodes: VNode[], pred: (n: Extract<VNode, { t: "el" }>) => boolean) => {
  const r: Extract<VNode, { t: "el" }>[] = [];
  walk(nodes, (n) => pred(n) && r.push(n));
  return r;
};
const many = (n: number, o: Partial<ViewClaim> = {}) =>
  Array.from({ length: n }, (_, i) => claim({ claim_id: `clm_${i}`, on_screen: false, log_index: i, ...o }));

describe("panel states", () => {
  it("unconfigured: onboarding card with 3 steps, real CLI flag, options button, no claims UI", () => {
    const t = viewTree(view({ status: "unconfigured", room: null, claims: [] }));
    const all = texts(t).join("|");
    expect(MINT_COMMAND).toContain("--harness extension");
    expect(all).toContain("--harness extension");
    expect(all).toContain("Not configured");
    expect(find(t, (n) => n.tag === "li" && n.children.some((c) => c.t === "text" || c.t === "el")).length).toBeGreaterThanOrEqual(3);
    expect(find(t, (n) => n.attrs?.["data-action"] === "open-options")).toHaveLength(1);
    expect(all).not.toContain("On this page");
    expect(all).toContain("never reach this device");
  });

  it("unauthorized: onboarding says the token was rejected", () => {
    const all = texts(viewTree(view({ status: "unauthorized", claims: [claim()] }))).join("|");
    expect(all).toContain("Your token was rejected");
    expect(all).not.toContain("On this page");
  });

  it("empty: calm empty state for no on-screen match", () => {
    const all = texts(viewTree(view({ claims: [], total_claims: 0 }))).join("|");
    expect(all).toContain("No verified fix matches what's on screen");
    expect(all).not.toContain("Elsewhere");
  });

  it("viewTree renders connection chip and error banner without live-region attributes (handled persistently outside #root)", () => {
    const t = viewTree(view({ status: "backoff", error: "Temporary failure" }));
    expect(find(t, (n) => n.attrs?.["aria-live"] !== undefined)).toHaveLength(0);
    expect(find(t, (n) => n.attrs?.role === "alert")).toHaveLength(0);
    expect(find(t, (n) => n.attrs?.["data-status"] === "backoff")).toHaveLength(1);
    expect(texts(find(t, (n) => !!n.cls?.includes("chip-label")))).toEqual(["Reconnecting"]);
    expect(texts(find(t, (n) => !!n.cls?.includes("banner--error")))).toEqual(["Temporary failure"]);
  });

  it("room id is middle-truncated with the full id in title", () => {
    const room = "web:docs.example.com/a/very/long/path/that/goes/on/and/on/charges";
    const t = viewTree(view({ room }));
    const id = find(t, (n) => !!n.cls?.includes("room-id"))[0]!;
    expect(id.attrs?.title).toBe(room);
    const shown = texts([id])[0]!;
    expect(shown.length).toBeLessThan(room.length);
    expect(shown).toContain("…");
    expect(shown.endsWith("charges")).toBe(true);
    expect(middleTruncate("short")).toBe("short");
  });

  it("many claims: elsewhere collapses past 3 with Show N more, expands, and sorts retired last", () => {
    const claims = [claim(), ...many(10, { state: "active" }), claim({ claim_id: "clm_r", state: "retired", on_screen: false }), claim({ claim_id: "clm_c", state: "contested", on_screen: false })];
    const t = viewTree(view({ claims, total_claims: claims.length }));
    const cards = find(t, (n) => n.tag === "article");
    expect(cards.filter((c) => c.attrs?.["data-on-screen"] === "false")).toHaveLength(3);
    const btn = find(t, (n) => n.attrs?.["data-action"] === "show-more")[0]!;
    expect(texts([btn])).toEqual(["Show 9 more"]);
    expect(btn.attrs?.["aria-expanded"]).toBe("false");

    const open: UiState = { elsewhereOpen: true, expanded: new Set() };
    const t2 = viewTree(view({ claims, total_claims: claims.length }), open);
    const off = find(t2, (n) => n.tag === "article" && n.attrs?.["data-on-screen"] === "false");
    expect(off).toHaveLength(12);
    expect(off[0]!.attrs?.["data-state"]).toBe("active");
    expect(off.at(-1)!.attrs?.["data-state"]).toBe("retired");
    expect(off.findIndex((c) => c.attrs?.["data-state"] === "contested")).toBeLessThan(off.findIndex((c) => c.attrs?.["data-state"] === "retired"));
    expect(texts(find(t2, (n) => n.attrs?.["data-action"] === "show-more"))).toEqual(["Show fewer"]);
  });

  it("does not collapse 3 or fewer elsewhere items", () => {
    const t = viewTree(view({ claims: many(3), total_claims: 3 }));
    expect(find(t, (n) => n.attrs?.["data-action"] === "show-more")).toHaveLength(0);
    expect(find(t, (n) => n.tag === "article")).toHaveLength(3);
  });

  it("claim cards: accent flag, meta line, contested label, focusable proof links, overflow toggle", () => {
    const long = "x".repeat(200);
    const t = viewTree(
      view({ claims: [claim({ summary: long, state: "contested", version_range: "5.0-5.2" })] }),
      { elsewhereOpen: false, expanded: new Set(), overflowing: new Set(["clm_1"]) },
    );
    const card = find(t, (n) => n.tag === "article")[0]!;
    expect(card.attrs?.["data-on-screen"]).toBe("true");
    const all = texts(t).join("|");
    expect(all).toContain("3 orgs · 2 vendors · v5.0–5.2");
    expect(all).toContain("contested: check before using");
    const links = find(t, (n) => n.tag === "a");
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l.attrs?.["data-proof"]).toBe("unchecked");
    expect(links.map((l) => l.attrs?.["data-focus-key"])).toEqual(["entry:clm_1", "proof:clm_1"]);
    const toggle = find(t, (n) => n.attrs?.["data-action"] === "toggle-summary")[0]!;
    expect(toggle.attrs).toMatchObject({ "data-key": "clm_1", "aria-expanded": "false" });
    const t2 = viewTree(view({ claims: [claim({ summary: long })] }), { elsewhereOpen: false, expanded: new Set(["clm_1"]) });
    expect(find(t2, (n) => !!n.cls?.includes("is-open"))).toHaveLength(1);
    // Character length alone does not emit toggle-summary without overflowing/expanded state.
    expect(find(viewTree(view({ claims: [claim({ summary: long })] })), (n) => n.attrs?.["data-action"] === "toggle-summary")).toHaveLength(0);
  });

  it("never renders staged content or per-claim fetches: only the typed fields appear", () => {
    expect(JSON.stringify(viewTree(view()))).not.toMatch(/staged_|innerHTML/);
  });
});

describe("allowlist", () => {
  const doc = (): DocLike => ({
    createTextNode: (s) => ({ text: s }),
    createElement: () => ({ className: "", textContent: null, setAttribute() {}, append() {} }),
  });
  const el = (tag: string, attrs?: Record<string, string>): VNode => ({ t: "el", tag, attrs, children: [] });

  it("every tag and attribute the view tree emits is allowlisted (mount does not throw)", () => {
    const claims = [claim({ summary: "y".repeat(200) }), ...many(5, { state: "contested" })];
    for (const status of ["open", "backoff", "unauthorized", "unconfigured"] as const)
      expect(() => mount(doc(), viewTree(view({ status, claims, error: "boom" }), { elsewhereOpen: false, expanded: new Set(["clm_1"]) }))).not.toThrow();
  });

  it("pins the exact allowlist so additions need an explicit change here", () => {
    expect([...ALLOWED_TAGS].sort()).toEqual(["a", "article", "button", "div", "footer", "h1", "h2", "header", "li", "ol", "p", "section", "span", "ul"]);
    expect([...ALLOWED_ATTRS].sort()).toEqual([
      "aria-expanded", "aria-hidden", "aria-live", "data-action", "data-focus-key", "data-key", "data-on-screen", "data-proof", "data-state", "data-status",
      "href", "rel", "role", "target", "title", "type",
    ]);
  });

  it("rejects anything not explicitly added", () => {
    for (const tag of ["svg", "img", "script", "iframe", "input", "style", "main", "code", "form"]) expect(() => mount(doc(), [el(tag)])).toThrow(/tag not allowed/);
    for (const a of ["onclick", "style", "id", "src", "srcdoc", "class", "data-evil", "aria-label", "aria-controls", "hidden"])
      expect(() => mount(doc(), [el("div", { [a]: "x" })])).toThrow(/attribute not allowed/);
  });
});

describe("badge", () => {
  it("counts on-screen verified claims only while live", () => {
    const cs = [claim(), claim({ claim_id: "b" }), claim({ claim_id: "c", state: "contested" }), claim({ claim_id: "d", on_screen: false })];
    expect(badgeText(view({ claims: cs }))).toBe("2");
    expect(badgeText(view({ claims: [] }))).toBe("");
    expect(badgeText(view({ claims: cs, status: "unconfigured" }))).toBe("");
    expect(badgeText(view({ claims: Array.from({ length: 120 }, (_, i) => claim({ claim_id: `c${i}` })) }))).toBe("99+");
  });
});

describe("options: test connection", () => {
  const ok = (body: unknown, status = 200) => async () => ({ ok: status < 400, status, json: async () => body });
  it("calls only the entered gateway's healthz, without credentials", async () => {
    const calls: { url: string; init: unknown }[] = [];
    const r = await testGateway("https://gw.example.dev/", async (url, init) => (calls.push({ url, init }), { ok: true, status: 200, json: async () => ({ ok: true }) }));
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://gw.example.dev/v1/healthz");
    expect(calls[0]!.init).toMatchObject({ credentials: "omit", method: "GET" });
  });
  it("explains failures", async () => {
    expect((await testGateway("ftp://x", ok({ ok: true }))).message).toMatch(/https/);
    expect((await testGateway("https://x.dev", ok({}, 503))).message).toContain("503");
    expect((await testGateway("https://x.dev", ok({ nope: 1 }))).message).toMatch(/not a Blindfold gateway/);
    expect((await testGateway("https://x.dev", async () => { throw new Error("net"); })).message).toMatch(/Could not reach/);
  });
});

describe("panel DOM mount (live regions, proof focus, overflow)", () => {
  function setupPanelDom() {
    const html = readFileSync(resolve(import.meta.dirname, "../static/panel.html"), "utf8");
    const win = new Window();
    win.document.write(html);
    const listeners: ((m: unknown) => void)[] = [];
    const disconnect: (() => void)[] = [];
    const posted: unknown[] = [];
    const port: PanelPort = {
      postMessage: (m) => posted.push(m),
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onDisconnect: { addListener: (fn) => disconnect.push(fn) },
    };
    const doc = win.document as unknown as Document;
    mountPanel(doc, port);
    const push = (v: PanelView) => {
      for (const fn of listeners) fn(v);
    };
    return { win, doc, push, posted };
  }

  it("updates persistent live regions outside #root only when status or error changes", () => {
    const { doc, push } = setupPanelDom();
    const root = doc.getElementById("root")!;
    const statusLive = doc.getElementById("status-live")!;
    const errorLive = doc.getElementById("error-live")!;
    expect(statusLive.getAttribute("aria-live")).toBe("polite");
    expect(errorLive.getAttribute("role")).toBe("alert");
    expect(statusLive.className).toContain("sr-only");
    expect(errorLive.className).toContain("sr-only");
    expect(root.contains(statusLive)).toBe(false);
    expect(root.contains(errorLive)).toBe(false);

    let statusWrites = 0;
    let errorWrites = 0;
    const textDesc = findPropDesc(statusLive, "textContent")!;
    Object.defineProperty(statusLive, "textContent", {
      get: () => textDesc.get!.call(statusLive),
      set: (v: string) => {
        statusWrites++;
        textDesc.set!.call(statusLive, v);
      },
    });
    Object.defineProperty(errorLive, "textContent", {
      get: () => textDesc.get!.call(errorLive),
      set: (v: string) => {
        errorWrites++;
        textDesc.set!.call(errorLive, v);
      },
    });

    push(view({ status: "open", error: null }));
    expect(statusLive.textContent).toBe("Live");
    expect(statusWrites).toBe(1);
    expect(errorWrites).toBe(0);

    // Unchanged status & error on subsequent view push must not touch live regions.
    push(view({ status: "open", error: null, people: 5 }));
    expect(statusWrites).toBe(1);
    expect(errorWrites).toBe(0);

    push(view({ status: "backoff", error: "Network hiccup" }));
    expect(statusLive.textContent).toBe("Reconnecting");
    expect(errorLive.textContent).toBe("Network hiccup");
    expect(statusWrites).toBe(2);
    expect(errorWrites).toBe(1);

    // Same backoff + same error again must not re-announce.
    push(view({ status: "backoff", error: "Network hiccup", agents: 2 }));
    expect(statusWrites).toBe(2);
    expect(errorWrites).toBe(1);

    // Clearing error updates #error-live once.
    push(view({ status: "open", error: null }));
    expect(statusLive.textContent).toBe("Live");
    expect(errorLive.textContent).toBe("");
    expect(statusWrites).toBe(3);
    expect(errorWrites).toBe(2);
  });

  it("restores focus on proof links across view pushes", () => {
    const { doc, push } = setupPanelDom();
    push(view());
    const link = doc.querySelector<HTMLElement>('[data-focus-key="entry:clm_1"]')!;
    expect(link).not.toBeNull();
    link.focus();
    expect(doc.activeElement).toBe(link);

    // Push a new view; DOM inside #root is replaced, focus must land on the new entry link.
    push(view({ people: 9 }));
    const nextLink = doc.querySelector<HTMLElement>('[data-focus-key="entry:clm_1"]')!;
    expect(nextLink).not.toBe(link);
    expect(doc.activeElement).toBe(nextLink);
  });

  it("detects post-mount summary overflow via scrollHeight > clientHeight", () => {
    const { win, doc, push } = setupPanelDom();
    const proto = win.HTMLElement.prototype;
    const origScroll = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
    const origClient = Object.getOwnPropertyDescriptor(proto, "clientHeight");
    Object.defineProperty(proto, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset?.key === "clm_overflow" ? 120 : 40;
      },
    });
    Object.defineProperty(proto, "clientHeight", {
      configurable: true,
      get() {
        return 60;
      },
    });
    try {
      push(view({
        claims: [
          claim({ claim_id: "clm_short", summary: "short summary" }),
          claim({ claim_id: "clm_overflow", summary: "wrapping summary" }),
        ],
      }));
      expect(doc.querySelector('[data-action="toggle-summary"][data-key="clm_short"]')).toBeNull();
      const moreBtn = doc.querySelector<HTMLButtonElement>('[data-action="toggle-summary"][data-key="clm_overflow"]')!;
      expect(moreBtn).not.toBeNull();
      expect(moreBtn.textContent).toBe("more");
      moreBtn.click();
      const lessBtn = doc.querySelector<HTMLButtonElement>('[data-action="toggle-summary"][data-key="clm_overflow"]')!;
      expect(lessBtn.textContent).toBe("less");
      expect(doc.querySelector('.claim-summary[data-key="clm_overflow"]')?.className).toContain("is-open");
    } finally {
      if (origScroll) Object.defineProperty(proto, "scrollHeight", origScroll);
      if (origClient) Object.defineProperty(proto, "clientHeight", origClient);
    }
  });
});

function findPropDesc(obj: unknown, key: string): PropertyDescriptor | undefined {
  let p = Object.getPrototypeOf(obj);
  while (p) {
    const d = Object.getOwnPropertyDescriptor(p, key);
    if (d) return d;
    p = Object.getPrototypeOf(p);
  }
  return undefined;
}
