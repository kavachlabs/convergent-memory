/**
 * Promotion-event and receipt adapter (section 9).
 *
 * Both targets POST to the dream worker over HTTP; the bundle declares no Queues (a workerd cluster refuses to start
 * with them), so there is no Cloudflare-specific path.
 *
 *   emitEvent     POST EVENTS_WEBHOOK_URL            body {event, log_index}   (the dream worker's POST /events)
 *   emitReceipts  POST EVENTS_RECEIPTS_URL           body ReceiptBatch         (the dream worker's POST /receipts)
 *                 default: EVENTS_WEBHOOK_URL with its last path segment replaced, ".../events" -> ".../receipts"
 *
 * Every request carries `Authorization: Bearer <EVENTS_TOKEN>` when EVENTS_TOKEN is set (the dream worker refuses
 * both routes without it) and an `Idempotency-Key` (event_id / batch_id) so the receiver can dedupe.
 *
 * Contract (review M6): delivery is retried with exponential backoff; after the final failed attempt the call THROWS
 * (EventDeliveryError), so the Room DO's pending pipeline keeps the row and retries later. A 4xx other than 408/429
 * is not retried within the call (it will not succeed by itself) but still throws. With EVENTS_WEBHOOK_URL unset both
 * functions are no-ops that resolve (events are then only in the transparency log).
 */

import type { CandidateBatch, PromotionEvent, ReceiptBatch } from "@cm/shared";
import type { Env } from "../env";

export interface EmitOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Total attempts (default 4). */
  attempts?: number;
  baseDelayMs?: number;
}

/** Adapter settings (declared in env.ts). EVENTS_RECEIPTS_URL defaults to one derived from EVENTS_WEBHOOK_URL (receiptsUrl). */
export type EventsEnv = Pick<Env, "EVENTS_WEBHOOK_URL" | "EVENTS_TOKEN" | "EVENTS_RECEIPTS_URL">;

/** R11: HTTP statuses indicating a permanent payload/verification rejection (not transient outage). */
export function isPermanentEventStatus(status: number): boolean {
  return status === 400 || status === 422;
}

export class EventDeliveryError extends Error {
  readonly permanent: boolean;
  constructor(
    readonly kind: "event" | "receipts" | "candidates",
    readonly key: string,
    readonly status: number,
  ) {
    super(`${kind} delivery failed (${key}, status ${status || "network"})`);
    this.name = "EventDeliveryError";
    this.permanent = isPermanentEventStatus(status);
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The receipts endpoint: EVENTS_RECEIPTS_URL, else EVENTS_WEBHOOK_URL with its last path segment replaced by
 * "receipts" (".../events" -> ".../receipts"; a base ending in "/" gets "receipts" appended). Null when neither is set.
 */
export function receiptsUrl(env: EventsEnv): string | null {
  if (env.EVENTS_RECEIPTS_URL) return env.EVENTS_RECEIPTS_URL;
  if (!env.EVENTS_WEBHOOK_URL) return null;
  const u = new URL(env.EVENTS_WEBHOOK_URL);
  u.pathname = u.pathname.endsWith("/") ? u.pathname + "receipts" : u.pathname.replace(/\/[^/]*$/, "/receipts");
  u.search = "";
  return u.toString();
}

async function post(
  env: EventsEnv,
  url: string,
  body: string,
  key: string,
  kind: "event" | "receipts" | "candidates",
  extra: Record<string, string>,
  opts: EmitOptions,
): Promise<void> {
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const attempts = Math.max(1, opts.attempts ?? 4);
  const base = opts.baseDelayMs ?? 250;
  let lastStatus = 0;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(env.EVENTS_TOKEN ? { authorization: `Bearer ${env.EVENTS_TOKEN}` } : {}),
          "idempotency-key": key,
          "x-cm-attempt": String(i + 1),
          ...extra,
        },
        body,
      });
      try {
        await res.body?.cancel();
      } catch {
        // already consumed / mocked body
      }
      if (res.ok) return;
      lastStatus = res.status;
      // 4xx (except 408/429) will not succeed on retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) break;
    } catch {
      lastStatus = 0;
    }
    if (i < attempts - 1) await sleep(base * 2 ** i);
  }
  console.error(JSON.stringify({ level: "error", msg: `${kind}_delivery_failed`, key, status: lastStatus }));
  throw new EventDeliveryError(kind, key, lastStatus);
}

/**
 * Deliver one log-appended event to the dream worker, with its log index (the dream worker verifies the event against
 * the log at that index). Throws after the final failed attempt.
 */
export async function emitEvent(env: EventsEnv, e: PromotionEvent, opts: EmitOptions, logIndex: number): Promise<void> {
  const url = env.EVENTS_WEBHOOK_URL;
  if (!url) return;
  if (!Number.isSafeInteger(logIndex) || logIndex < 0) throw new EventDeliveryError("event", e.event_id, 0);
  const body = JSON.stringify({ event: e, log_index: logIndex });
  await post(env, url, body, e.event_id, "event", { "x-cm-event-id": e.event_id, "x-cm-event-type": e.type }, opts);
}

/** Forward a batch of verified, signed receipts to the dream worker. Throws after the final failed attempt. */
export async function emitReceipts(env: EventsEnv, batch: ReceiptBatch, opts: EmitOptions = {}): Promise<void> {
  const url = receiptsUrl(env);
  if (!url || batch.receipts.length === 0) return;
  await post(env, url, JSON.stringify(batch), batch.batch_id, "receipts", { "x-cm-batch-id": batch.batch_id }, opts);
}

/**
 * N1: the candidates endpoint, a sibling of the receipts endpoint (".../receipts" -> ".../candidates"). Null when no
 * receipts endpoint is configured.
 */
export function candidatesUrl(env: EventsEnv): string | null {
  const r = receiptsUrl(env);
  if (!r) return null;
  const u = new URL(r);
  u.pathname = u.pathname.endsWith("/") ? u.pathname + "candidates" : u.pathname.replace(/\/[^/]*$/, "/candidates");
  return u.toString();
}

/**
 * N1: forward one promoted claim's private candidate list to the dream worker (POST /candidates, same EVENTS_TOKEN as
 * receipts). Throws after the final failed attempt; the dream worker answers 409 until it has ingested the promotion
 * event, so the room's outbox keeps the batch and retries.
 */
export async function emitCandidates(env: EventsEnv, batch: CandidateBatch, opts: EmitOptions = {}): Promise<void> {
  const url = candidatesUrl(env);
  if (!url || batch.candidates.length === 0) return;
  await post(env, url, JSON.stringify(batch), batch.batch_id, "candidates", { "x-cm-batch-id": batch.batch_id }, opts);
}
