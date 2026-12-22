/**
 * RoomsRpc over HTTP (self-hosted, review M9). A workerd cluster cannot declare service bindings, so the dream
 * worker reaches the rooms worker's RoomsService through the gateway's internal route instead:
 *
 *   POST {ROOMS_URL}/v1/internal/rooms/{method}   {"args": [...]}  ->  {"result": ...}
 *   Authorization: Bearer <ROOMS_RPC_TOKEN>
 *
 * The method set and semantics are identical to the Cloudflare service binding (RoomsService).
 */

import type { RoomsRpc } from "./worker";

export const ROOMS_RPC_PATH = "/v1/internal/rooms/";

export function httpRoomsRpc(base: string, token: string, f: typeof fetch): RoomsRpc {
  const root = base.replace(/\/+$/, "");
  const call = async <T>(method: string, args: unknown[]): Promise<T> => {
    const res = await f(`${root}${ROOMS_RPC_PATH}${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ args }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`rooms rpc ${method} returned ${res.status}`);
    }
    return ((await res.json()) as { result: T }).result;
  };
  return {
    retireBySection: (room, sectionHash, opId) => call("retireBySection", [room, sectionHash, opId]),
    retireMerged: (room, sectionHash, opId) => call("retireMerged", [room, sectionHash, opId]),
    warmDigest: async (room) => {
      await call("warmDigest", [room]);
    },
    setReputation: (org, score, cluster, opId, attest) =>
      call("setReputation", attest === undefined ? [org, score, cluster, opId] : [org, score, cluster, opId, attest]),
    computeReputation: (edges, principals = []) => call("computeReputation", [edges, principals]),
    orgPublicKeys: (orgs) => call("orgPublicKeys", [orgs]),
    failureStats: (rooms) => call("failureStats", [rooms]),
    publishRoot: () => call("publishRoot", []),
  };
}
