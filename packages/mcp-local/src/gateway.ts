/**
 * Gateway access for the local MCP server: a thin adapter over @cm/client-core's createGatewayClient
 * (same routes, same room-id encoding, same error mapping as every other client). The digest GET carries
 * only the room id: never the error, never a signature.
 */
import { createGatewayClient, type FetchLike, type GatewayResult } from "@cm/client-core";
import type { Claim, ConsistencyProof, Digest, InclusionProof, ReceiptInput, RoomProofsResponse, RoomStatus, TreeHead } from "@cm/shared";

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`gateway ${status} ${code}`);
  }
}

export interface Gateway {
  getDigest(roomId: string): Promise<Digest>;
  stage(roomId: string, claim: Claim, sig: string): Promise<void>;
  receipts(roomId: string, receipts: { receipt: ReceiptInput; sig: string }[]): Promise<void>;
  status(roomId: string): Promise<RoomStatus>;
  /** Transparency-log reads (unverified: see logVerifier.ts). */
  logHead(): Promise<TreeHead>;
  logConsistency(from: number, to: number): Promise<ConsistencyProof>;
  logProof(claimId: string): Promise<InclusionProof>;
  roomProofs(roomId: string): Promise<RoomProofsResponse>;
}

function unwrap<T>(r: GatewayResult<T>): T {
  if (!r.ok) throw new GatewayError(r.status, r.error);
  return r.value;
}

export function createGateway(baseUrl: string, token: string | undefined, fetchImpl: typeof fetch = fetch): Gateway {
  const opts = {
    baseUrl,
    getToken: () => token,
    fetch: ((url: string, init?: RequestInit) => fetchImpl(url, init)) as FetchLike,
  };
  const gw = createGatewayClient(opts);
  return {
    async getDigest(roomId) {
      const v = unwrap(await gw.getDigest(roomId));
      if (v.notModified) throw new GatewayError(304, "not_modified"); // never sent If-None-Match
      return v.digest;
    },
    async stage(roomId, claim, sig) {
      unwrap(await gw.stage(roomId, claim, sig));
    },
    async receipts(roomId, items) {
      // ReceiptBatcher owns batching and retry; use a one-shot client so nothing stays queued here.
      let flushError: GatewayError | null = null;
      const once = createGatewayClient({
        ...opts,
        receiptBatchSize: 1_000,
        onReceiptFlushError: (_room, error) => {
          flushError = new GatewayError(0, error);
        },
      });
      for (const it of items) once.queueReceipt(roomId, it);
      await once.flushReceipts();
      const pending = once.pendingReceipts(roomId);
      once.close();
      if (pending > 0 || flushError) throw flushError ?? new GatewayError(0, "unavailable");
    },
    async status(roomId) {
      return unwrap(await gw.status(roomId));
    },
    async logHead() {
      return unwrap(await gw.logHead());
    },
    async logConsistency(from, to) {
      return unwrap(await gw.logConsistency(from, to));
    },
    async logProof(claimId) {
      return unwrap(await gw.logProof(claimId));
    },
    async roomProofs(roomId) {
      return unwrap(await gw.roomProofs(roomId));
    },
  };
}
