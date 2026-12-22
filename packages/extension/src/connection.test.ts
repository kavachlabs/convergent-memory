import { describe, expect, it } from "vitest";
import { RECONNECT_MAX_MS, RECONNECT_MIN_MS } from "@cm/shared";
import { PresenceCoalescer, RoomConnection, parseServerMessage } from "./connection";
import type { ConnStatus } from "./protocol";
import { FakeClock, FakeSocket } from "./testutil";

function setup(version = 0) {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const statuses: ConnStatus[] = [];
  const msgs: unknown[] = [];
  let v = version;
  const conn = new RoomConnection({
    url: "wss://gw/x", token: "tok", clock,
    lastDigestVersion: () => v,
    createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; },
    onMessage: (m) => msgs.push(m),
    onStatus: (s) => statuses.push(s),
  });
  return { clock, sockets, statuses, msgs, conn, setV: (n: number) => (v = n) };
}

describe("PresenceCoalescer", () => {
  it("sends at most one frame per 10s and keeps the latest state", () => {
    const clock = new FakeClock();
    const sent: string[] = [];
    const p = new PresenceCoalescer((s) => sent.push(s), clock);
    p.set("reading");
    p.set("working");
    p.set("idle");
    p.set("reading");
    expect(sent).toEqual(["reading"]);
    clock.advance(9_999);
    expect(sent).toEqual(["reading"]);
    clock.advance(1);
    expect(sent).toEqual(["reading"]); // trailing state equals last sent -> nothing to say
    p.set("working"); // interval elapsed: immediate
    p.set("idle"); // within interval: held
    p.set("working"); // back to what was last sent: nothing to say
    clock.advance(10_000);
    expect(sent).toEqual(["reading", "working"]);
  });
  it("trailing edge sends the last distinct state", () => {
    const clock = new FakeClock();
    const sent: string[] = [];
    const p = new PresenceCoalescer((s) => sent.push(s), clock);
    p.set("reading");
    clock.advance(3_000);
    p.set("working");
    p.set("idle");
    clock.advance(7_000);
    expect(sent).toEqual(["reading", "idle"]);
  });
});

describe("RoomConnection", () => {
  it("sends hello with kind extension and resume version on open", () => {
    const { sockets, conn, statuses, setV } = setup();
    setV(7);
    conn.start();
    sockets[0]!.open();
    expect(sockets[0]!.frames()[0]).toEqual({ type: "hello", token: "tok", client: "extension", last_digest_version: 7 });
    expect(statuses).toEqual(["connecting", "open"]);
  });

  it("reconnects with jittered, growing, capped backoff and resumes from latest version", () => {
    const { clock, sockets, conn, setV, statuses } = setup();
    clock.r = 0;
    conn.start();
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      sockets[i]!.drop();
      expect(conn.status).toBe("backoff");
      let waited = 0;
      while (sockets.length === i + 1) {
        clock.advance(500);
        waited += 500;
        if (waited > 40_000) throw new Error("never reconnected");
      }
      delays.push(waited);
    }
    expect(delays[0]!).toBeGreaterThanOrEqual(RECONNECT_MIN_MS);
    expect(delays[0]!).toBeLessThanOrEqual(1_000);
    for (let i = 1; i < delays.length; i++) expect(delays[i]!).toBeGreaterThanOrEqual(delays[i - 1]!);
    expect(Math.max(...delays)).toBeLessThanOrEqual(RECONNECT_MAX_MS);
    setV(9);
    sockets.at(-1)!.open();
    expect(sockets.at(-1)!.frames()[0]!.last_digest_version).toBe(9);
    expect(statuses.at(-1)).toBe("open");
  });

  it("resets backoff after the server speaks, and does not double-schedule on error+close", () => {
    const { clock, sockets, conn } = setup();
    clock.r = 0;
    conn.start();
    sockets[0]!.drop();
    clock.advance(1_000);
    sockets[1]!.open();
    sockets[1]!.recv({ type: "presence_summary", people: 1, agents: 0 });
    sockets[1]!.onerror?.();
    sockets[1]!.onclose?.();
    expect(clock.pending()).toBe(1);
    clock.advance(1_000);
    expect(sockets.length).toBe(3);
  });

  it("stops retrying on unauthorized and can be restarted", () => {
    const { clock, sockets, conn } = setup();
    conn.start();
    sockets[0]!.open();
    sockets[0]!.recv({ type: "error", code: "unauthorized" });
    expect(conn.status).toBe("unauthorized");
    sockets[0]!.drop();
    clock.advance(60_000);
    expect(sockets.length).toBe(1);
    conn.start();
    expect(sockets.length).toBe(2);
  });

  it("stop() closes the socket and cancels retries", () => {
    const { clock, sockets, conn } = setup();
    conn.start();
    sockets[0]!.drop();
    conn.stop();
    clock.advance(60_000);
    expect(sockets.length).toBe(1);
    conn.start();
    conn.stop();
    expect(sockets[1]!.closed).toBe(true);
  });

  it("re-sends current presence after reconnect (within the interval rule)", () => {
    const { clock, sockets, conn } = setup();
    clock.r = 0;
    conn.start();
    sockets[0]!.open();
    conn.setPresence("reading");
    sockets[0]!.drop();
    clock.advance(1_000);
    sockets[1]!.open();
    expect(sockets[1]!.frames().map((f) => f.type)).toEqual(["hello"]);
    clock.advance(10_000);
    expect(sockets[1]!.frames().map((f) => f.type)).toEqual(["hello", "presence"]);
  });
});

describe("parseServerMessage", () => {
  it("accepts well-formed frames and rejects the rest", () => {
    expect(parseServerMessage('{"type":"digest_changed","digest_version":3}')).toEqual({ type: "digest_changed", digest_version: 3 });
    expect(parseServerMessage('{"type":"claim_state","claim_id":"clm_x","state":"retired"}')).not.toBeNull();
    expect(parseServerMessage('{"type":"claim_state","claim_id":"clm_x","state":"active"}')).toBeNull();
    expect(parseServerMessage('{"type":"presence_summary","people":-1,"agents":0}')).toBeNull();
    expect(parseServerMessage("not json")).toBeNull();
    expect(parseServerMessage(new ArrayBuffer(2))).toBeNull();
    expect(parseServerMessage("x".repeat(5000))).toBeNull();
    expect(parseServerMessage('{"type":"evil"}')).toBeNull();
  });
});
