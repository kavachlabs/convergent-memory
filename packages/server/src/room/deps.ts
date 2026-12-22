/**
 * Outbound dependencies of the Room DO, behind one interface so tests (and failure drills) can swap
 * them without touching the bindings. `defaultDeps` wires the real bindings and T5's adapters.
 */

import {
  logShardFor,
  logShardName,
  peekAgentToken,
  principalName,
  type CandidateBatch,
  type PromotionEvent,
  type ReceiptBatch,
  type Reputation,
  type VerifiedAgent,
} from "@cm/shared";
import { purgeDigest } from "../adapters/cache";
import { emitCandidates, emitEvent, emitReceipts } from "../adapters/events";
import { runSandboxProbe, type SandboxProbeRequest } from "../adapters/sandbox";
import type { Env } from "../env";

export interface RoomDeps {
  /** PrincipalRPC.reputation() of `principal:<org>`. */
  reputation(org: string): Promise<Reputation>;
  /** PrincipalRPC.verifyAgent(token) on the token's own principal (websocket hello without gateway header). */
  verifyAgent(token: string): Promise<VerifiedAgent | null>;
  /** PrincipalRPC.agentStatus(agentKey, iat) of `principal:<org>` (L7: revoked / cut-off / rotated-out agents). */
  agentStatus(org: string, agentKey: string, iat: number): Promise<{ valid: boolean }>;
  /** Tell `principal:<org>` this room holds a socket of one of its agents (so a revocation re-checks the room). */
  noteSocketRoom(org: string, roomId: string): Promise<void>;
  /** LogRPC.append on the room's shard. Must be idempotent per opId. */
  logAppend(roomId: string, e: PromotionEvent, opId: string): Promise<{ index: number; root: string }>;
  /** Digest cache purge (adapter, T5). Re-runnable. */
  purgeDigest(roomId: string, digestVersion: number): Promise<void>;
  /** Promotion-event emit (adapter). Re-runnable; consumers dedupe on event_id. THROWS after its final failed attempt. */
  emitEvent(e: PromotionEvent, logIndex: number): Promise<void>;
  /** Forward verified receipts to the dream worker (adapter). Re-runnable (batch_id); throws after its final failure. */
  emitReceipts(batch: ReceiptBatch): Promise<void>;
  /** N1: forward a promoted claim's private candidate list to the dream worker (adapter). Re-runnable; throws on failure. */
  emitCandidates(batch: CandidateBatch): Promise<void>;
  /** Tier-2 sandbox re-check (adapter, external runner). True only on a validated pass; never throws. */
  sandboxProbe(req: SandboxProbeRequest): Promise<boolean>;
}

export function defaultDeps(env: Env): RoomDeps {
  const principal = (org: string) => env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(org)));
  return {
    async reputation(org) {
      return (await principal(org).reputation()) as Reputation;
    },
    async verifyAgent(token) {
      const p = peekAgentToken(token);
      if (!p.ok) return null;
      return ((await principal(p.value.payload.org).verifyAgent(token)) as VerifiedAgent | null) ?? null;
    },
    async agentStatus(org, agentKey, iat) {
      const r = (await principal(org).agentStatus(agentKey, iat)) as { valid: boolean };
      return { valid: r?.valid === true };
    },
    async noteSocketRoom(org, roomId) {
      await principal(org).noteSocketRoom(roomId);
    },
    async logAppend(roomId, e, opId) {
      const log = env.LOG.get(env.LOG.idFromName(logShardName(logShardFor(roomId))));
      return (await log.append(e, opId)) as { index: number; root: string };
    },
    purgeDigest: (roomId, v) => purgeDigest(env, roomId, v),
    emitEvent: (e, logIndex) => emitEvent(env, e, {}, logIndex),
    emitReceipts: (batch) => emitReceipts(env, batch),
    emitCandidates: (batch) => emitCandidates(env, batch),
    sandboxProbe: (req) => runSandboxProbe(env, req),
  };
}
