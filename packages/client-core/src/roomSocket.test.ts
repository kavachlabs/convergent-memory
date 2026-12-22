import { RECONNECT_MAX_MS, RECONNECT_MIN_MS, WS_PING_FRAME, reconnectDelay } from "@cm/shared";
import { describe, expect, it, vi } from "vitest";
import type { TimerApi } from "./gatewayClient";
import { createRoomSocket, toWsUrl, type SocketStatus, type WebSocketLike } from "./roomSocket";

class FakeWs implements WebSocketLike {
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: WebSocketLike["onopen"] = null;
  onmessage: WebSocketLike["onmessage"] = null;
  onclose: WebSocketLike["onclose"] = null;
  onerror: WebSocketLike["onerror"] = null;
  constructor(public url: string) {}
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  // test helpers
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  recv(m: unknown) {
    this.onmessage?.({ data: typeof m === "string" ? m : JSON.stringify(m) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function harness(over: Partial<Parameters<typeof createRoomSocket>[0]> = {}) {
  const sockets: FakeWs[] = [];
  let next = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const timers: TimerApi = {
    setTimeout: (fn, ms) => {
      pending.set(next, { fn, ms });
      return next++;
    },
    clearTimeout: (h) => void pending.delete(h as number),
  };
  const statuses: SocketStatus[] = [];
  const digestEvents: number[] = [];
  let clock = 1_000_000;
  const sock = createRoomSocket({
    baseUrl: "https://gw.example",
    roomId: "web:demo.rooms.local/quickstart",
    client: "extension",
    getToken: () => "tok",
    wsFactory: (u) => {
      const s = new FakeWs(u);
      sockets.push(s);
      return s;
    },
    timers,
    rand: () => 0.5,
    now: () => clock,
    onStatus: (s) => statuses.push(s),
    onDigestChanged: (v) => digestEvents.push(v),
    ...over,
  });
  const fire = (pred: (ms: number) => boolean) => {
    for (const [k, v] of [...pending]) if (pred(v.ms)) {
      pending.delete(k);
      v.fn();
    }
  };
  return { sock, sockets, pending, statuses, digestEvents, fire, tick: (ms: number) => void (clock += ms) };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("toWsUrl", () => {
  it("switches scheme and encodes the room", () => {
    expect(toWsUrl("https://gw.example/", "web:a.com/x")).toBe("wss://gw.example/v1/rooms/web%3Aa.com%2Fx/ws");
    expect(toWsUrl("http://localhost:8787", "cli:supabase")).toBe("ws://localhost:8787/v1/rooms/cli%3Asupabase/ws");
  });
});

describe("room socket", () => {
  it("fetches a fresh single-use ticket before every connect and never puts the token in the URL", async () => {
    let n = 0;
    const h = harness({ getTicket: async () => (++n === 2 ? null : "tkt" + n) });
    h.sock.connect();
    await flush();
    expect(h.sockets).toHaveLength(1);
    const u = new URL(h.sockets[0]!.url);
    expect(u.searchParams.get("ticket")).toBe("tkt1");
    expect(u.searchParams.get("kind")).toBe("extension");
    expect(u.searchParams.has("token")).toBe(false);
    expect(h.sockets[0]!.url).not.toContain("tok&");
    h.sockets[0]!.open();
    await flush();
    h.sockets[0]!.drop();
    // Reconnect #1: ticket fetch fails -> back off, no socket.
    h.fire(() => true);
    await flush();
    expect(h.sockets).toHaveLength(1);
    expect(h.sock.status).toBe("reconnecting");
    // Reconnect #2: a NEW ticket.
    h.fire(() => true);
    await flush();
    expect(h.sockets).toHaveLength(2);
    expect(new URL(h.sockets[1]!.url).searchParams.get("ticket")).toBe("tkt3");
  });

  it("connects, sends hello with last digest version, and reports digest_changed", async () => {
    const h = harness({ lastDigestVersion: 4 });
    h.sock.connect();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]!.url).toContain("/ws");
    h.sockets[0]!.open();
    await flush();
    expect(JSON.parse(h.sockets[0]!.sent[0]!)).toEqual({ type: "hello", token: "tok", client: "extension", last_digest_version: 4 });
    expect(h.sock.status).toBe("open");
    h.sockets[0]!.recv({ type: "digest_changed", digest_version: 5 });
    h.sockets[0]!.recv({ type: "digest_changed", digest_version: 5 });
    h.sockets[0]!.recv({ type: "digest_changed", digest_version: 3 });
    expect(h.digestEvents).toEqual([5]);
    expect(h.sock.lastDigestVersion).toBe(5);
  });
  it("ignores malformed frames", async () => {
    const h = harness();
    h.sock.connect();
    h.sockets[0]!.open();
    await flush();
    h.sockets[0]!.recv("not json");
    h.sockets[0]!.recv({ type: "digest_changed", digest_version: "x" });
    h.sockets[0]!.recv({ type: "evil" });
    expect(h.digestEvents).toEqual([]);
  });
  it("dispatches claim_state, presence_summary and errors", async () => {
    const claimState = vi.fn();
    const presence = vi.fn();
    const serverErr = vi.fn();
    const h = harness({ onClaimState: claimState, onPresenceSummary: presence, onServerError: serverErr });
    h.sock.connect();
    h.sockets[0]!.open();
    await flush();
    h.sockets[0]!.recv({ type: "claim_state", claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV", state: "contested" });
    h.sockets[0]!.recv({ type: "presence_summary", people: 2, agents: 1 });
    h.sockets[0]!.recv({ type: "error", code: "rate_limited" });
    expect(claimState).toHaveBeenCalledOnce();
    expect(presence).toHaveBeenCalledWith({ type: "presence_summary", people: 2, agents: 1 });
    expect(serverErr).toHaveBeenCalledWith("rate_limited");
  });
  it("reconnects with jittered backoff and resumes from the last digest version", async () => {
    const h = harness();
    h.sock.connect();
    h.sockets[0]!.open();
    await flush();
    h.sockets[0]!.recv({ type: "digest_changed", digest_version: 9 });
    h.sockets[0]!.drop();
    expect(h.sock.status).toBe("reconnecting");
    const delays = [...h.pending.values()].map((p) => p.ms);
    expect(delays).toEqual([reconnectDelay(0, () => 0.5)]);
    h.fire((ms) => ms >= RECONNECT_MIN_MS);
    expect(h.sockets).toHaveLength(2);
    h.sockets[1]!.open();
    await flush();
    expect(JSON.parse(h.sockets[1]!.sent[0]!).last_digest_version).toBe(9);
  });
  it("backs off exponentially while failing and resets after a healthy message", async () => {
    const h = harness();
    h.sock.connect();
    const seen: number[] = [];
    for (let i = 0; i < 7; i++) {
      h.sockets[h.sockets.length - 1]!.drop();
      const ms = [...h.pending.values()].map((p) => p.ms);
      seen.push(ms[0]!);
      h.fire(() => true);
    }
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6].map((a) => reconnectDelay(a, () => 0.5)));
    expect(Math.max(...seen)).toBeLessThanOrEqual(RECONNECT_MAX_MS);
    const last = h.sockets[h.sockets.length - 1]!;
    last.open();
    await flush();
    last.recv({ type: "pong" });
    last.drop();
    expect([...h.pending.values()].map((p) => p.ms)).toEqual([reconnectDelay(0, () => 0.5)]);
  });
  it("retries when the factory throws", () => {
    let n = 0;
    const h = harness({
      wsFactory: () => {
        n++;
        throw new Error("boom");
      },
    });
    h.sock.connect();
    expect(n).toBe(1);
    expect(h.pending.size).toBe(1);
  });
  it("close() stops reconnecting and ignores late events", async () => {
    const h = harness();
    h.sock.connect();
    const s = h.sockets[0]!;
    s.open();
    await flush();
    h.sock.close();
    expect(s.closed).toBe(true);
    expect(h.sock.status).toBe("closed");
    s.drop();
    expect(h.pending.size).toBe(0);
    expect(h.sockets).toHaveLength(1);
  });
  it("sends pings on a timer", async () => {
    const h = harness({ pingIntervalMs: 1000 });
    h.sock.connect();
    h.sockets[0]!.open();
    await flush();
    h.fire((ms) => ms === 1000);
    expect(h.sockets[0]!.sent).toContain(WS_PING_FRAME);
  });
  it("markDigestVersion advances the resume point", async () => {
    const h = harness();
    h.sock.markDigestVersion(12);
    h.sock.markDigestVersion(7);
    h.sock.connect();
    h.sockets[0]!.open();
    await flush();
    expect(JSON.parse(h.sockets[0]!.sent[0]!).last_digest_version).toBe(12);
  });
  it("rate-limits presence frames", async () => {
    const h = harness();
    expect(h.sock.setPresence("reading")).toBe(false); // not open
    h.sock.connect();
    h.sockets[0]!.open();
    await flush();
    expect(h.sock.setPresence("reading")).toBe(true);
    h.tick(5_000);
    expect(h.sock.setPresence("working")).toBe(false);
    h.tick(6_000);
    expect(h.sock.setPresence("working")).toBe(true);
    expect(h.sockets[0]!.sent.filter((s) => s.includes("presence"))).toHaveLength(2);
  });
});
