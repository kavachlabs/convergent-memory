/** Events adapter (lane F3): emitEvent / emitReceipts retry, Idempotency-Key, throw-after-final-attempt, no-op. */
import type { PromotionEvent, ReceiptBatch } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { EventDeliveryError, candidatesUrl, emitEvent, emitReceipts, isPermanentEventStatus, receiptsUrl } from "../../src/adapters/events";

const evt = { event_id: "evt_01JZ0000000000000000000000", type: "retirement", room: "web:docs.acme.dev/x" } as unknown as PromotionEvent;
const batch: ReceiptBatch = {
  batch_id: "rb_01JZ0000000000000000000000",
  room: "web:docs.acme.dev/x",
  receipts: [
    {
      input: { claim_id: "clm_01JZ0000000000000000000000", resolved: true, version: "5.0.0", env_hash: "e".repeat(64), at: 1 },
      sig: "s",
      agent_key: "k",
      org: "dns:a.dev",
      weight: 1,
    },
  ],
};
const noSleep = { sleep: async () => {} };

function recorder(statuses: (number | Error)[]) {
  const calls: { url: string; headers: Headers; body: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: new Headers(init.headers), body: String(init.body) });
    const s = statuses[Math.min(calls.length - 1, statuses.length - 1)]!;
    if (s instanceof Error) throw s;
    return new Response(null, { status: s });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("emitEvent", () => {
  it("posts {event, log_index} with bearer and idempotency key; retries 5xx then succeeds", async () => {
    const { f, calls } = recorder([503, 500, 204]);
    await emitEvent({ EVENTS_WEBHOOK_URL: "https://dream.test/events", EVENTS_TOKEN: "tok" }, evt, { fetch: f, ...noSleep }, 9);
    expect(calls).toHaveLength(3);
    expect(JSON.parse(calls[0]!.body)).toEqual({ event: evt, log_index: 9 });
    for (const c of calls) {
      expect(c.headers.get("idempotency-key")).toBe(evt.event_id);
      expect(c.headers.get("authorization")).toBe("Bearer tok");
    }
    expect(calls.map((c) => c.headers.get("x-cm-attempt"))).toEqual(["1", "2", "3"]);
  });

  it("throws EventDeliveryError after the final failed attempt, with exponential backoff", async () => {
    const { f, calls } = recorder([new Error("down")]);
    const waits: number[] = [];
    const p = emitEvent({ EVENTS_WEBHOOK_URL: "https://dream.test/events" }, evt, { fetch: f, sleep: async (ms) => void waits.push(ms), attempts: 4, baseDelayMs: 100 }, 1);
    await expect(p).rejects.toBeInstanceOf(EventDeliveryError);
    expect(calls).toHaveLength(4);
    expect(waits).toEqual([100, 200, 400]);
  });

  it("a permanent 4xx is not retried but still throws; 429 is retried", async () => {
    const a = recorder([422]);
    await expect(emitEvent({ EVENTS_WEBHOOK_URL: "https://d.test/events" }, evt, { fetch: a.f, ...noSleep }, 1)).rejects.toThrow(/status 422/);
    expect(a.calls).toHaveLength(1);
    const b = recorder([429, 200]);
    await emitEvent({ EVENTS_WEBHOOK_URL: "https://d.test/events" }, evt, { fetch: b.f, ...noSleep }, 1);
    expect(b.calls).toHaveLength(2);
    expect(isPermanentEventStatus(400)).toBe(true);
    expect(isPermanentEventStatus(422)).toBe(true);
    expect(isPermanentEventStatus(409)).toBe(false);
    expect(isPermanentEventStatus(503)).toBe(false);
    expect(new EventDeliveryError("receipts", "rb_1", 422).permanent).toBe(true);
    expect(new EventDeliveryError("receipts", "rb_1", 503).permanent).toBe(false);
  });

  it("always sends log_index; refuses a missing or malformed one without posting", async () => {
    const { f, calls } = recorder([204]);
    const env = { EVENTS_WEBHOOK_URL: "https://dream.test/events" };
    await expect(emitEvent(env, evt, { fetch: f, ...noSleep }, undefined as unknown as number)).rejects.toBeInstanceOf(EventDeliveryError);
    await expect(emitEvent(env, evt, { fetch: f, ...noSleep }, -1)).rejects.toBeInstanceOf(EventDeliveryError);
    expect(calls).toHaveLength(0);
    await emitEvent(env, evt, { fetch: f, ...noSleep }, 0);
    expect(JSON.parse(calls[0]!.body)).toEqual({ event: evt, log_index: 0 });
  });

  it("is a no-op without EVENTS_WEBHOOK_URL", async () => {
    const { f, calls } = recorder([500]);
    await expect(emitEvent({}, evt, { fetch: f }, 1)).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe("emitReceipts", () => {
  it("derives the receipts URL from the events URL unless EVENTS_RECEIPTS_URL is set", () => {
    expect(receiptsUrl({ EVENTS_WEBHOOK_URL: "https://dream.test/events" })).toBe("https://dream.test/receipts");
    // N1: candidate batches go to the sibling route.
    expect(candidatesUrl({ EVENTS_WEBHOOK_URL: "https://dream.test/events" })).toBe("https://dream.test/candidates");
    expect(candidatesUrl({ EVENTS_RECEIPTS_URL: "https://d.test/x/receipts" })).toBe("https://d.test/x/candidates");
    expect(candidatesUrl({})).toBeNull();
    expect(receiptsUrl({ EVENTS_WEBHOOK_URL: "http://198.51.100.60:8787/events?x=1" })).toBe("http://198.51.100.60:8787/receipts");
    expect(receiptsUrl({ EVENTS_WEBHOOK_URL: "https://dream.test/hooks/" })).toBe("https://dream.test/hooks/receipts");
    expect(receiptsUrl({ EVENTS_WEBHOOK_URL: "https://dream.test/events", EVENTS_RECEIPTS_URL: "https://r.test/in" })).toBe("https://r.test/in");
    expect(receiptsUrl({})).toBeNull();
    expect(receiptsUrl({ EVENTS_RECEIPTS_URL: "https://r.test/in" })).toBe("https://r.test/in");
  });

  it("posts the ReceiptBatch with batch_id as Idempotency-Key, retries, then throws", async () => {
    const ok = recorder([503, 200]);
    await emitReceipts({ EVENTS_WEBHOOK_URL: "https://dream.test/events", EVENTS_TOKEN: "tok" }, batch, { fetch: ok.f, ...noSleep });
    expect(ok.calls).toHaveLength(2);
    expect(ok.calls[0]!.url).toBe("https://dream.test/receipts");
    expect(JSON.parse(ok.calls[0]!.body)).toEqual(batch);
    expect(ok.calls[1]!.headers.get("idempotency-key")).toBe(batch.batch_id);
    expect(ok.calls[1]!.headers.get("authorization")).toBe("Bearer tok");
    const bad = recorder([502]);
    await expect(emitReceipts({ EVENTS_WEBHOOK_URL: "https://dream.test/events" }, batch, { fetch: bad.f, ...noSleep })).rejects.toBeInstanceOf(
      EventDeliveryError,
    );
    expect(bad.calls).toHaveLength(4);
  });

  it("is a no-op without a URL or with an empty batch", async () => {
    const { f, calls } = recorder([500]);
    await expect(emitReceipts({}, batch, { fetch: f })).resolves.toBeUndefined();
    await expect(emitReceipts({ EVENTS_WEBHOOK_URL: "https://d.test/events" }, { ...batch, receipts: [] }, { fetch: f })).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});
