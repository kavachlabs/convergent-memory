import type { Clock, SocketLike } from "./connection";

export class FakeClock implements Clock {
  t = 1_000_000;
  private timers: { id: number; at: number; fn: () => void }[] = [];
  private next = 1;
  r = 0.5;
  now() { return this.t; }
  rand() { return this.r; }
  setTimeout(fn: () => void, ms: number) {
    const id = this.next++;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  }
  clearTimeout(h: unknown) { this.timers = this.timers.filter((x) => x.id !== h); }
  pending() { return this.timers.length; }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = end;
  }
}

export class FakeSocket implements SocketLike {
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  send(d: string) { this.sent.push(d); }
  close() { this.closed = true; }
  open() { this.onopen?.(); }
  recv(m: unknown) { this.onmessage?.({ data: typeof m === "string" ? m : JSON.stringify(m) }); }
  drop() { this.onclose?.(); }
  frames() { return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>); }
}

export function memKV(init: Record<string, unknown> = {}) {
  const m = new Map(Object.entries(init));
  return { m, get: async (k: string) => m.get(k), set: async (k: string, v: unknown) => void m.set(k, v) };
}

export const H = "a".repeat(64);
export const entry = (over: Record<string, unknown> = {}) => ({
  claim_id: "clm_" + "0".repeat(26), cluster_id: "cl1", error_sig: H, section_hash: H, version_range: ">=2.0.0",
  kind: "rename_param", fix: { symbol: "POST /v1/messages", from: "temperature", to: "temp" }, risk_tier: 1, state: "active",
  principals: 3, vendors: 2, evidence: { before_status: 400, after_status: 200 }, promoted_at: 1, log_index: 12, ...over,
});

