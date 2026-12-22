import type { ReceiptInput } from "@cm/shared";
import type { Core } from "./core";
import type { Gateway } from "./gateway";

interface Pending {
  roomId: string;
  receipt: ReceiptInput;
  sig: string;
}

/** Signs 1-bit receipts and sends them to the gateway in per-room batches. */
export class ReceiptBatcher {
  private queue: Pending[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sent = new Set<string>();

  constructor(
    private gw: Gateway,
    private core: Pick<Core, "signReceipt">,
    private privateKey: string,
    private opts: { flushMs?: number; maxBatch?: number; onError?: (e: unknown) => void } = {},
  ) {}

  /** Enqueue (once per claim per session). */
  async add(roomId: string, receipt: ReceiptInput): Promise<void> {
    if (this.sent.has(receipt.claim_id)) return;
    this.sent.add(receipt.claim_id);
    const sig = await this.core.signReceipt(receipt, this.privateKey);
    this.queue.push({ roomId, receipt, sig });
    if (this.queue.length >= (this.opts.maxBatch ?? 20)) void this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.opts.flushMs ?? 1500);
      this.timer.unref?.();
    }
  }

  get pending(): number {
    return this.queue.length;
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const batch = this.queue;
    this.queue = [];
    const byRoom = new Map<string, Pending[]>();
    for (const p of batch) (byRoom.get(p.roomId) ?? byRoom.set(p.roomId, []).get(p.roomId)!).push(p);
    for (const [roomId, items] of byRoom) {
      try {
        await this.gw.receipts(roomId, items.map(({ receipt, sig }) => ({ receipt, sig })));
      } catch (e) {
        this.opts.onError?.(e);
        for (const i of items) this.sent.delete(i.receipt.claim_id);
      }
    }
  }
}
