import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { CONFIG_KEY, Controller, digestKey, MAX_STALE_RETRIES, STALE_RETRY_MS } from "./controller";
import { ALLOWLIST_VERSION, DEFAULT_ALLOWLIST } from "@cm/client-core";
import { manifestMatchPatterns, roomIdForUrl } from "./core";
import { testGateway } from "./gatewayTest";
import { initOptions, type OptionsChrome } from "./options";
import type { PanelView } from "./protocol";
import m from "../static/manifest.json";
import { FakeClock, FakeSocket, entry, memKV } from "./testutil";

const H = "a".repeat(64);
const ROOM = "web:docs.x.dev/quickstart";
const digest = (v: number, claims: unknown[] = [entry({ section_hash: H })]) => ({
  room: ROOM, digest_version: v, generated_at: 1, claims,
});

function setup(opts: { cached?: unknown; configured?: boolean; responses?: unknown[] } = {}) {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const fetched: { url: string; auth: string | undefined }[] = [];
  const tickets: { method: string | undefined; auth: string | undefined }[] = [];
  const responses = opts.responses ?? [digest(1)];
  const local = memKV(opts.configured === false ? {} : { [CONFIG_KEY]: { gatewayUrl: "https://gw.example.dev/", token: "tok" } });
  const session = memKV(opts.cached ? { [digestKey(ROOM)]: opts.cached } : {});
  const c = new Controller({
    local, session, clock,
    fetch: async (url, init) => {
      if (url.endsWith("/ws-ticket")) {
        tickets.push({ method: init.method, auth: init.headers.authorization });
        return { ok: true, json: async () => ({ ticket: "T".repeat(43), expires_at: 0 }) };
      }
      fetched.push({ url, auth: init.headers.authorization });
      const body = responses.shift() ?? digest(1);
      return { ok: true, json: async () => body };
    },
    createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; },
    roomIdForUrl: (u) => (u.startsWith("https://docs.x.dev/quickstart") ? ROOM : null),
  });
  const views: PanelView[] = [];
  c.subscribe((v) => views.push(v));
  return { c, clock, sockets, fetched, tickets, views, session, local, last: () => views.at(-1)! };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("Controller", () => {
  it("opens one socket for the active room, hello carries cached version, digest refetch via cache url", async () => {
    const t = setup({ cached: digest(3), responses: [digest(4)] });
    await t.c.loadConfig();
    await t.c.handlePage(1, "https://docs.x.dev/quickstart", [H], true);
    await tick();
    expect(t.sockets.length).toBe(1);
    expect(t.sockets[0]!.url).toBe(`wss://gw.example.dev/v1/rooms/web%3Adocs.x.dev%2Fquickstart/ws?kind=extension&ticket=${"T".repeat(43)}`);
    expect(t.sockets[0]!.url).not.toContain("tok");
    expect(t.tickets).toEqual([{ method: "POST", auth: "Bearer tok" }]);
    t.sockets[0]!.open();
    expect(t.sockets[0]!.frames()[0]).toMatchObject({ type: "hello", client: "extension", last_digest_version: 3 });
    t.sockets[0]!.recv({ type: "digest_changed", digest_version: 4 });
    await tick();
    expect(t.fetched[0]).toEqual({ url: "https://gw.example.dev/v1/rooms/web%3Adocs.x.dev%2Fquickstart/digest?v=4", auth: "Bearer tok" });
    expect((t.session.m.get(digestKey(ROOM)) as { digest_version: number }).digest_version).toBe(4);
    expect(t.last().digest_version).toBe(4);
  });

  it("matches claims to visible sections and applies presence + claim_state", async () => {
    const t = setup({ cached: digest(1) });
    await t.c.loadConfig();
    await t.c.handlePage(1, "https://docs.x.dev/quickstart", [H], true);
    await tick();
    t.sockets[0]!.open();
    t.sockets[0]!.recv({ type: "presence_summary", people: 4, agents: 2 });
    expect(t.last()).toMatchObject({ people: 4, agents: 2, status: "open" });
    expect(t.last().claims[0]).toMatchObject({ on_screen: true, state: "active", log_index: 12 });
    expect(t.last().claims[0]!.log_proof_url).toContain("https://gw.example.dev/v1/log/proof?claim=clm_");
    t.sockets[0]!.recv({ type: "claim_state", claim_id: t.last().claims[0]!.claim_id, state: "contested" });
    expect(t.last().claims[0]!.state).toBe("contested");
    await t.c.handlePage(1, "https://docs.x.dev/quickstart", ["b".repeat(64)], true);
    await tick();
    expect(t.last().claims[0]!.on_screen).toBe(false);
  });

  it("keeps cached claims and reports an error when the digest fetch fails", async () => {
    const t = setup({ cached: digest(1) });
    t.c["d"].fetch = async () => ({ ok: false, json: async () => ({}) });
    await t.c.loadConfig();
    await t.c.handlePage(1, "https://docs.x.dev/quickstart", [H], true);
    await tick();
    await t.c.refreshDigest(2);
    expect(t.last().error).toMatch(/cached/);
    expect(t.last().claims.length).toBe(1);
  });

  it("ignores non-allowlisted pages and switches rooms with exactly one live socket", async () => {
    const t = setup();
    await t.c.loadConfig();
    await t.c.handlePage(1, "https://evil.example/quickstart", [H], true);
    await tick();
    expect(t.sockets.length).toBe(0);
    await t.c.handlePage(2, "https://docs.x.dev/quickstart", [H], true);
    await tick();
    expect(t.sockets.length).toBe(1);
    await t.c.tabClosed(2);
    expect(t.sockets[0]!.closed).toBe(true);
    expect(t.last().room).toBeNull();
  });

  it("is unconfigured without a token and never connects", async () => {
    const t = setup({ configured: false });
    await t.c.loadConfig();
    await t.c.handlePage(1, "https://docs.x.dev/quickstart", [H], true);
    await tick();
    expect(t.sockets.length).toBe(0);
    expect(t.last().status).toBe("unconfigured");
  });

  it("goes idle after inactivity", async () => {
    const t = setup();
    await t.c.loadConfig();
    await t.c.handlePage(1, "https://docs.x.dev/quickstart", [H], true);
    await tick();
    t.sockets[0]!.open();
    t.clock.advance(11_000);
    t.clock.advance(120_000);
    t.clock.advance(11_000);
    const types = t.sockets[0]!.frames().map((f) => f.state ?? f.type);
    expect(types).toEqual(["hello", "reading", "idle"]);
  });

  it("rejects a digest for a different room", async () => {
    const t = setup({ responses: [{ ...digest(5), room: "web:other.dev/x" }] });
    await t.c.loadConfig();
    await t.c.handlePage(1, "https://docs.x.dev/quickstart", [H], true);
    await tick();
    t.sockets[0]!.open();
    await tick();
    expect(t.last().digest_version).toBe(0);
    expect(t.last().error).not.toBeNull();
  });

  it("R9: retries ?v=N when an older digest is returned until the requested version arrives", async () => {
    const t = setup({ cached: digest(3), responses: [digest(3), digest(4)] });
    await t.c.loadConfig();
    await t.c.handlePage(1, "https://docs.x.dev/quickstart", [H], true);
    await tick();
    t.sockets[0]!.open();
    t.sockets[0]!.recv({ type: "digest_changed", digest_version: 4 });
    await tick();
    expect(t.fetched).toHaveLength(1);
    expect(t.last().digest_version).toBe(3);

    t.clock.advance(STALE_RETRY_MS);
    await tick();
    expect(t.fetched).toHaveLength(2);
    expect(t.fetched[1]!.url).toContain("?v=4");
    expect(t.last().digest_version).toBe(4);
    expect(t.last().error).toBeNull();
  });

  it("R9: stops retrying and reports an error if ?v=N keeps returning an older digest", async () => {
    const t = setup({ cached: digest(3), responses: [digest(3), digest(3), digest(3), digest(3), digest(3)] });
    await t.c.loadConfig();
    await t.c.handlePage(1, "https://docs.x.dev/quickstart", [H], true);
    await tick();
    t.sockets[0]!.open();
    t.sockets[0]!.recv({ type: "digest_changed", digest_version: 4 });
    await tick();
    for (let i = 1; i <= MAX_STALE_RETRIES; i++) {
      t.clock.advance(STALE_RETRY_MS * i);
      await tick();
    }
    expect(t.fetched).toHaveLength(1 + MAX_STALE_RETRIES);
    expect(t.last().digest_version).toBe(3);
    expect(t.last().error).toMatch(/cached/);
  });
});

describe("manifest", () => {
  it("content script and host permissions are exactly client-core's DEFAULT_ALLOWLIST v2, never <all_urls>", () => {
    expect(ALLOWLIST_VERSION).toBe(2);
    expect(DEFAULT_ALLOWLIST.version).toBe(2);
    const matches: string[] = m.content_scripts[0]!.matches;
    expect(matches.length).toBe(DEFAULT_ALLOWLIST.origins.length);
    expect(matches.length).toBeGreaterThanOrEqual(65);
    expect([...m.host_permissions].sort()).toEqual([...matches].sort());
    // Generated by scripts/gen-manifest.mjs; this fails if the checked-in manifest drifts from the allowlist.
    expect([...matches].sort()).toEqual(manifestMatchPatterns(DEFAULT_ALLOWLIST).sort());
    const hosts = matches.map((x) => x.replace(/^[^:]+:\/\//, "").replace(/\/\*$/, ""));
    expect(new Set(hosts)).toEqual(new Set(DEFAULT_ALLOWLIST.origins));
    expect(matches).toContain("*://demo.rooms.local/*");
    expect(matches).toContain("https://nextjs.org/*");
    expect(matches).toContain("https://context7.com/*");
    expect(matches).toContain("https://fastapi.tiangolo.com/*");
    expect(matches).toContain("https://docs.rs/*");
    expect(matches).toContain("https://pkg.go.dev/*");
    expect(m.optional_host_permissions).toEqual(expect.arrayContaining(["https://*/*", "http://localhost/*", "http://127.0.0.1/*"]));
    expect(JSON.stringify(m)).not.toContain("<all_urls>");
    expect(m.permissions).toContain("storage");
    expect(m.background.type).toBe("module");
    expect(roomIdForUrl("https://docs.anthropic.com/en/api?x=1#frag")).toBe("web:docs.anthropic.com/en/api");
    expect(roomIdForUrl("https://nextjs.org/docs/app?utm=1#routing")).toBe("web:nextjs.org/docs/app");
    expect(roomIdForUrl("https://context7.com/upstash/redis")).toBe("web:context7.com/upstash/redis");
    expect(roomIdForUrl("https://docs.rs/axum/latest/axum/#routing")).toBe("web:docs.rs/axum/latest/axum");
    expect(roomIdForUrl("https://mail.example.com/inbox")).toBeNull();
  });
});

describe("options page (F11 & F16)", () => {
  async function setupOptions(opts: {
    initial?: { gatewayUrl?: string; token?: string };
    requestPermission?: (origins: string[]) => Promise<boolean>;
    removePermission?: (origins: string[]) => Promise<boolean>;
    fetchOk?: boolean;
  } = {}) {
    const html = readFileSync(resolve(import.meta.dirname, "../static/options.html"), "utf8");
    const win = new Window();
    win.document.write(html);
    const store = new Map<string, unknown>(opts.initial ? [[CONFIG_KEY, opts.initial]] : []);
    const requested: string[][] = [];
    const removed: string[][] = [];
    const chromeApi: OptionsChrome = {
      storage: {
        local: {
          get: async (k) => (store.has(k) ? { [k]: store.get(k) } : {}),
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) store.set(k, v);
          },
          remove: async (k) => {
            store.delete(k);
          },
        },
      },
      permissions: {
        request: async ({ origins }) => {
          requested.push(origins);
          return opts.requestPermission ? opts.requestPermission(origins) : true;
        },
        remove: async ({ origins }) => {
          removed.push(origins);
          return opts.removePermission ? opts.removePermission(origins) : true;
        },
      },
    };
    const fetchCalls: string[] = [];
    const doc = win.document as unknown as Document;
    await initOptions(doc, chromeApi, async (url) => {
      fetchCalls.push(url);
      return { ok: opts.fetchOk ?? true, status: opts.fetchOk === false ? 503 : 200, json: async () => ({ ok: true }) };
    });
    return {
      win, doc, store, requested, removed, fetchCalls,
      gateway: doc.getElementById("gateway") as HTMLInputElement,
      token: doc.getElementById("token") as HTMLInputElement,
      msg: doc.getElementById("msg") as HTMLElement,
      form: doc.getElementById("form") as HTMLFormElement,
      testBtn: doc.getElementById("test") as HTMLButtonElement,
      clearBtn: doc.getElementById("clear") as HTMLButtonElement,
    };
  }

  it("supports http://127.0.0.1 gateway in testGateway and options Save/Test", async () => {
    const calls: string[] = [];
    const r = await testGateway("http://127.0.0.1:8791", async (url) => {
      calls.push(url);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    expect(r.ok).toBe(true);
    expect(calls).toEqual(["http://127.0.0.1:8791/v1/healthz"]);

    const o = await setupOptions();
    o.gateway.value = "http://127.0.0.1:8791";
    o.token.value = "tok_123";
    o.testBtn.click();
    await tick();
    expect(o.requested).toContainEqual(["http://127.0.0.1:8791/*"]);
    expect(o.fetchCalls).toEqual(["http://127.0.0.1:8791/v1/healthz"]);
    expect(o.msg.textContent).toMatch(/^✓ /);

    o.form.dispatchEvent(new o.win.Event("submit", { cancelable: true }) as unknown as Event);
    await tick();
    expect(o.msg.textContent).toBe("Saved.");
    expect(o.store.get(CONFIG_KEY)).toEqual({ gatewayUrl: "http://127.0.0.1:8791", token: "tok_123" });
  });

  it("shows ✗ error instead of hanging on Testing… when permissions.request rejects", async () => {
    const o = await setupOptions({
      requestPermission: async () => { throw new Error("Permissions are not optional"); },
    });
    o.gateway.value = "http://127.0.0.1:8791";
    o.token.value = "tok_123";

    o.testBtn.click();
    await tick();
    expect(o.msg.textContent).not.toBe("Testing…");
    expect(o.msg.textContent).toMatch(/^✗ /);
    expect(o.msg.dataset.tone).toBe("bad");

    o.form.dispatchEvent(new o.win.Event("submit", { cancelable: true }) as unknown as Event);
    await tick();
    expect(o.msg.textContent).toMatch(/^✗ /);
    expect(o.msg.dataset.tone).toBe("bad");
  });

  it("F16: revokes old origin permission when gateway origin changes or Clear is clicked", async () => {
    const o = await setupOptions({ initial: { gatewayUrl: "https://old.example.dev", token: "tok_old" } });
    o.gateway.value = "http://127.0.0.1:8791";
    o.token.value = "tok_new";
    o.form.dispatchEvent(new o.win.Event("submit", { cancelable: true }) as unknown as Event);
    await tick();
    expect(o.removed).toEqual([["https://old.example.dev/*"]]);
    expect(o.msg.textContent).toBe("Saved.");

    o.clearBtn.click();
    await tick();
    expect(o.removed).toEqual([["https://old.example.dev/*"], ["http://127.0.0.1:8791/*"]]);
    expect(o.store.has(CONFIG_KEY)).toBe(false);
    expect(o.msg.textContent).toBe("Cleared.");
  });
});
