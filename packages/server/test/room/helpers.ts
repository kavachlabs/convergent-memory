/** Test helpers for the Room DO: claim builders, fake deps (Principal / Log / adapters), socket helpers. */

import type { SandboxProbeRequest } from "../../src/adapters/sandbox";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  encodeAgentToken,
  newClaimId,
  opId,
  type CandidateBatch,
  type Claim,
  type PromotionEvent,
  type Receipt,
  type ReceiptBatch,
  type Reputation,
  type SignedClaim,
  type VerifiedAgent,
} from "@cm/shared";
import type { RoomDO } from "../../src/room/RoomDO";
import type { RoomDeps } from "../../src/room/deps";

let roomCounter = 0;
export function freshRoom(): { roomId: string; stub: DurableObjectStub<RoomDO> } {
  const roomId = `web:docs.example.com/room-${Date.now().toString(36)}-${++roomCounter}`;
  return { roomId, stub: env.ROOM.get(env.ROOM.idFromName(roomId)) };
}

export const SECTION = "a".repeat(64);
export const ERROR_SIG = "b".repeat(64);
export const ENV_A = "e".repeat(64);
export const ENV_B = "f".repeat(64);

export function addHeaderClaim(room: string, over: Partial<Claim> = {}): Claim {
  return {
    claim_id: newClaimId(),
    room,
    section_hash: SECTION,
    version_range: ">=5.0.0 <6",
    error_sig: ERROR_SIG,
    error_norm: "http 400 missing_header idempotency-key post /v2/charge",
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
    evidence: { before_status: 400, after_status: 200 },
    risk_tier: 1,
    ...over,
  } as Claim;
}

export function changeDefaultClaim(room: string, over: Partial<Claim> = {}): Claim {
  return addHeaderClaim(room, {
    kind: "change_default",
    fix: { symbol: "client.charges.create", option: "timeout", value: 30 },
    risk_tier: 2,
    ...over,
  } as Partial<Claim>);
}

let keyCounter = 0;
export function agentKey(): string {
  return ("k" + (++keyCounter).toString(36)).padEnd(43, "A");
}

export function signed(
  claim: Claim,
  org: string,
  vendor = "anthropic",
  harness = "claude-code",
  key = agentKey(),
  iat = Date.now(),
): SignedClaim {
  return {
    claim,
    sig: "S".repeat(86),
    // The room peeks the (gateway-verified) token for its iat (L7); it must name the same org and agent key.
    token: tokenFor(org, key, iat),
    agent_key: key,
    agent: { org, vendor, harness },
  };
}

export function receipt(
  claimId: string,
  org: string,
  resolved: boolean,
  over: Partial<Receipt> = {},
): Receipt {
  return {
    claim_id: claimId,
    resolved,
    version: "5.1.0",
    env_hash: ENV_A,
    at: Date.now(),
    sig: "S".repeat(86),
    agent_key: agentKey(),
    agent: { org, vendor: "anthropic", harness: "claude-code" },
    ...over,
  };
}

export function tokenFor(org: string, key = agentKey(), iat = Date.now(), harness = "claude-code"): string {
  return encodeAgentToken(
    { v: 1, org, agent_key: key, harness, vendor: "anthropic", iat, exp: iat + 3600_000 },
    new Uint8Array(64).fill(7),
  );
}

export interface FakeDeps {
  deps: RoomDeps;
  reps: Map<string, Reputation>;
  log: PromotionEvent[];
  logOps: Map<string, number>;
  appendCalls: number;
  purges: number[];
  emits: PromotionEvent[];
  failLog: boolean;
  failPurge: boolean;
  /** emitEvent / emitReceipts throw (the adapters' contract after their final failed attempt). */
  failEmit: boolean;
  failEmitReceipts: boolean;
  receiptBatches: ReceiptBatch[];
  /** N1: candidate batches forwarded to the dream worker. */
  candidateBatches: CandidateBatch[];
  emitAttempts: number;
  verified: Map<string, VerifiedAgent>;
  /** Sandbox verdict returned to the room; probes received. */
  sandboxPass: boolean;
  sandboxProbes: SandboxProbeRequest[];
  /** Log index passed with each emitted event. */
  emitIndexes: number[];
  /** agentStatus: agent keys reported invalid (revoked); per-org cut-off (iat < it is invalid); calls made. */
  revoked: Set<string>;
  notBefore: Map<string, number>;
  statusCalls: Array<{ org: string; agentKey: string; iat: number }>;
  failStatus: boolean;
  /** noteSocketRoom calls (org, room). */
  socketRooms: Array<[string, string]>;
}

/** Fake Principal/Log/adapters. Unknown orgs: established (0.8) and their own trust cluster. */
export function fakeDeps(): FakeDeps {
  const f: FakeDeps = {
    reps: new Map(),
    log: [],
    logOps: new Map(),
    appendCalls: 0,
    purges: [],
    emits: [],
    failLog: false,
    failPurge: false,
    failEmit: false,
    failEmitReceipts: false,
    receiptBatches: [],
    candidateBatches: [],
    emitAttempts: 0,
    verified: new Map(),
    sandboxPass: false,
    sandboxProbes: [],
    emitIndexes: [],
    revoked: new Set(),
    notBefore: new Map(),
    statusCalls: [],
    failStatus: false,
    socketRooms: [],
    deps: undefined as unknown as RoomDeps,
  };
  f.deps = {
    async reputation(org) {
      return f.reps.get(org) ?? { score: 0.8, cluster: "tc-" + org.replace(/[^a-z0-9]/g, "") };
    },
    async verifyAgent(token) {
      return f.verified.get(token) ?? null;
    },
    async logAppend(_room, e, op) {
      f.appendCalls++;
      if (f.failLog) throw new Error("log down");
      const prior = f.logOps.get(op);
      if (prior !== undefined) return { index: prior, root: "r" };
      const i = f.log.length;
      f.log.push(e);
      f.logOps.set(op, i);
      return { index: i, root: "r" };
    },
    async purgeDigest(_room, v) {
      if (f.failPurge) throw new Error("purge down");
      f.purges.push(v);
    },
    async emitEvent(e, logIndex) {
      f.emitAttempts++;
      if (f.failEmit) throw new Error("dream worker down");
      f.emits.push(e);
      f.emitIndexes.push(logIndex);
    },
    async agentStatus(org, agentKey, iat) {
      f.statusCalls.push({ org, agentKey, iat });
      if (f.failStatus) throw new Error("principal down");
      return { valid: !f.revoked.has(agentKey) && iat >= (f.notBefore.get(org) ?? 0) };
    },
    async noteSocketRoom(org, room) {
      f.socketRooms.push([org, room]);
    },
    async emitReceipts(batch) {
      if (f.failEmitReceipts) throw new Error("dream worker down");
      f.receiptBatches.push(batch);
    },
    async emitCandidates(batch) {
      if (f.failEmitReceipts) throw new Error("dream worker down");
      f.candidateBatches.push(batch);
    },
    async sandboxProbe(req) {
      f.sandboxProbes.push(req);
      return f.sandboxPass;
    },
  };
  return f;
}

export async function install(stub: DurableObjectStub<RoomDO>, f: FakeDeps): Promise<void> {
  await runInDurableObject(stub, (i: RoomDO) => {
    i.deps = f.deps;
  });
}

/** Stage one claim per (org, vendor) pair; returns the claims. */
export async function stageAll(
  stub: DurableObjectStub<RoomDO>,
  room: string,
  parts: Array<[org: string, vendor: string]>,
  make: (room: string) => Claim = addHeaderClaim,
): Promise<Claim[]> {
  const out: Claim[] = [];
  for (const [org, vendor] of parts) {
    const c = make(room);
    const r = await stub.stage(signed(c, org, vendor), opId());
    if (!r.accepted) throw new Error("stage rejected");
    out.push(c);
  }
  return out;
}

export function sql<T extends Record<string, SqlStorageValue>>(stub: DurableObjectStub<RoomDO>, q: string, ...b: SqlStorageValue[]): Promise<T[]> {
  return runInDurableObject(stub, (_i, state) => state.storage.sql.exec<T>(q, ...b).toArray());
}

export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}
