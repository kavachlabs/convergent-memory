/**
 * RoomsService: the "rooms" worker's RPC surface for the dream worker (service binding ROOMS, named
 * entrypoint "RoomsService"). Internal only: a WorkerEntrypoint is not reachable over HTTP, and nothing
 * here returns staged claim content.
 *
 *   retireBySection / retireMerged   section changed / docs fix merged upstream -> room transitions
 *   markSandboxPassed                operator path (the room's own alarm normally does this, decision 8b)
 *   warmDigest                       fill the digest cache for hot rooms
 *   setReputation                    write a score into the org's Principal DO (source "nightly" or "rpc", N9)
 *                                    "nightly" needs the attestation computeReputation issued (or the service binding)
 *   computeReputation                EigenTrust (shared computeReputation) over receipt-count edges,
 *                                    pre-trusted = FOUNDING_PRINCIPALS, every known org listed (N5)
 *   orgPublicKeys                    bound org public keys (dream verifies forwarded agent tokens, N7)
 *   failureStats                     counts-only staging aggregates per room (gap reports)
 *   publishRoot                      daily tree-head publication of the log
 */

import { isRoomAllowed } from "@cm/client-core";
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  ORG_ID_RE,
  canonicalJson,
  computeReputation as eigenTrust,
  deriveOpId,
  isOpId,
  logShardName,
  parseRoomId,
  principalName,
  sha256Hex,
  trustEdgesFromCounts,
  ulid,
  type ReputationRunRecord,
  type RoomFailureStat,
  type TreeHead,
  type TrustEdgeCounts,
} from "@cm/shared";
import { getDigestCached } from "./adapters/cache";
import type { Env } from "./env";

export interface ReputationScore {
  score: number;
  cluster: string;
  /** N9: "<issued_at_ms>.<mac>", proof that this server computed the score (see reputationAttestation). */
  attest?: string;
}

/** How long a computeReputation attestation stays valid for setReputation. */
export const REPUTATION_ATTEST_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * N9: HMAC over a computed score, under VERIFY_CHALLENGE_SECRET (held by the rooms server only, never by the dream
 * worker) with a distinct input shape ({purpose, org, score, cluster, at}) so it cannot collide with a challenge nonce.
 * Returns null when the secret is unset or too short (then every HTTP write is recorded as "rpc").
 */
export async function reputationAttestation(
  env: Pick<Env, "VERIFY_CHALLENGE_SECRET">,
  org: string,
  score: number,
  cluster: string,
  at: number,
): Promise<string | null> {
  const secret = env.VERIFY_CHALLENGE_SECRET;
  if (typeof secret !== "string" || secret.length < 32) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, enc.encode(canonicalJson({ purpose: "reputation-attest", org, score, cluster, at }))),
  );
  let hex = "";
  for (const b of mac) hex += b.toString(16).padStart(2, "0");
  return `${at}.${hex}`;
}

async function attestationValid(env: Env, org: string, score: number, cluster: string, attest: unknown, now: number): Promise<boolean> {
  if (typeof attest !== "string") return false;
  const m = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(attest);
  if (!m) return false;
  const at = Number(m[1]);
  if (!(at <= now && now - at <= REPUTATION_ATTEST_TTL_MS)) return false;
  const want = await reputationAttestation(env, org, score, cluster, at);
  if (!want) return false;
  let d = want.length ^ attest.length;
  for (let i = 0; i < Math.min(want.length, attest.length); i++) d |= want.charCodeAt(i) ^ attest.charCodeAt(i);
  return d === 0;
}

function room(env: Env, roomId: string) {
  if (!parseRoomId(roomId).ok) throw new Error("bad room id");
  return env.ROOM.get(env.ROOM.idFromName(roomId));
}

/** Founding principals from the FOUNDING_PRINCIPALS var (comma or whitespace separated org ids). */
export function foundingPrincipals(env: Pick<Env, "FOUNDING_PRINCIPALS">): string[] {
  return (env.FOUNDING_PRINCIPALS ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => ORG_ID_RE.test(s));
}

export class RoomsService extends WorkerEntrypoint<Env> {
  async retireBySection(roomId: string, sectionHash: string, opId: string): Promise<number> {
    return room(this.env, roomId).retireBySection(sectionHash, opId);
  }

  async retireMerged(roomId: string, sectionHash: string, opId: string): Promise<number> {
    return room(this.env, roomId).retireMerged(sectionHash, opId);
  }

  async markSandboxPassed(roomId: string, clusterId: string, opId: string): Promise<boolean> {
    return room(this.env, roomId).markSandboxPassed(clusterId, opId);
  }

  async warmDigest(roomId: string): Promise<void> {
    await getDigestCached(this.env, roomId, undefined, () => room(this.env, roomId).digest(), (p) => this.ctx.waitUntil(p));
  }

  /**
   * N9: the audit source records what the server can vouch for.
   *  - ROOMS_RPC_TOKEN unset: reachable only over the service binding, i.e. the dream worker's nightly job: "nightly".
   *  - Token set (also served over HTTP to any token holder): "nightly" only for a score this server itself computed
   *    (a valid, fresh `attest` from computeReputation for exactly this org/score/cluster); anything else is "rpc",
   *    which the Principal DO appends to the transparency log as an override.
   */
  async setReputation(org: string, score: number, cluster: string, opId: string, attest?: string): Promise<boolean> {
    if (!ORG_ID_RE.test(org) || !isOpId(opId)) return false;
    const p = this.env.PRINCIPAL.get(this.env.PRINCIPAL.idFromName(principalName(org)));
    const rpcExposed = typeof this.env.ROOMS_RPC_TOKEN === "string" && this.env.ROOMS_RPC_TOKEN.length >= 32; // as rooms-http.ts
    const computed = !rpcExposed || (await attestationValid(this.env, org, score, cluster, attest, Date.now()));
    return p.setReputation(score, cluster, opId, computed ? "nightly" : "rpc");
  }

  /**
   * Pure: no state is written (the dream worker writes results back with setReputation).
   * N5: `principals` lists every org the dream worker knows (graph Principal nodes, which include every org it ever
   * scored). Each gets an explicit entry, so an org absent from the edges (a removed founder, an org with an operator
   * override) is written back as 0 instead of keeping its old score.
   */
  async computeReputation(edges: TrustEdgeCounts[], principals: string[] = []): Promise<Record<string, ReputationScore>> {
    const list = Array.isArray(edges)
      ? edges
          .filter((e) => ORG_ID_RE.test(e?.rater) && ORG_ID_RE.test(e?.ratee))
          .map((e) => ({ rater: e.rater, ratee: e.ratee, positive: e.positive, negative: e.negative }))
      : [];
    const founders = [...new Set(foundingPrincipals(this.env))].sort();
    const known = Array.isArray(principals) ? principals.filter((o) => typeof o === "string" && ORG_ID_RE.test(o)).slice(0, 100_000) : [];
    const r = eigenTrust(trustEdgesFromCounts(list), founders, {}, [...founders, ...known]);
    const out: Record<string, ReputationScore> = {};
    const at = Date.now();
    if (this.env.LOG && typeof this.env.LOG.get === "function") {
      const log = this.env.LOG.get(this.env.LOG.idFromName(logShardName(0)));
      if (log && typeof log.appendAudit === "function") {
        const edgesHash = await sha256Hex(canonicalJson({ edges: list, principals: known, founders }));
        const eventId = "evt_" + ulid(at);
        const runRecord: ReputationRunRecord = {
          type: "reputation_run",
          event_id: eventId,
          edges_hash: edgesHash,
          edge_count: list.length,
          principal_count: known.length,
          founders,
          at,
        };
        await log.appendAudit(runRecord, await deriveOpId("rep_run", eventId));
      }
    }
    for (const [org, v] of r.principals) {
      const attest = await reputationAttestation(this.env, org, v.score, v.cluster, at);
      out[org] = attest ? { score: v.score, cluster: v.cluster, attest } : { score: v.score, cluster: v.cluster };
    }
    return out;
  }

  /**
   * N7 / C1 residual: the bound org public keys (public data, as GET /v1/principals/{org}) of the given orgs, so the dream
   * worker can verify the org-signed agent token forwarded with each receipt. null for an unknown / unverified org.
   */
  async orgPublicKeys(orgs: string[] = []): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    const list = [...new Set(Array.isArray(orgs) ? orgs.filter((o) => typeof o === "string" && ORG_ID_RE.test(o)) : [])].slice(0, 1000);
    await Promise.all(
      list.map(async (o) => {
        const info = await this.env.PRINCIPAL.get(this.env.PRINCIPAL.idFromName(principalName(o))).info();
        out[o] = info.verified && typeof info.pubkey === "string" ? info.pubkey : null;
      }),
    );
    return out;
  }

  /** Counts-only staging aggregates for the given rooms (allowlisted rooms only; the dream worker passes its hot rooms). */
  async failureStats(rooms: string[] = []): Promise<RoomFailureStat[]> {
    const out: RoomFailureStat[] = [];
    for (const r of Array.isArray(rooms) ? rooms.slice(0, 200) : []) {
      if (!parseRoomId(r).ok || !isRoomAllowed(r)) continue;
      out.push(...(await room(this.env, r).failureStats()));
    }
    return out;
  }

  /** Daily root publication (dream nightly cron). */
  async publishRoot(): Promise<{ head: TreeHead; payload: string }> {
    const log = this.env.LOG.get(this.env.LOG.idFromName(logShardName(0)));
    return log.publishRoot();
  }
}
