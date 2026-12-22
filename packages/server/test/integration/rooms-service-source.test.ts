/**
 * N9 (docs/REVIEW-2.md), rooms-service part: a reputation write through RoomsService is audited as "nightly" only when
 * the method is reachable over the service binding alone (ROOMS_RPC_TOKEN unset). With the internal HTTP route enabled,
 * any token holder can call it, so an arbitrary score is recorded as "rpc" (and logged as an override); only a score this
 * server computed (carrying computeReputation's attestation) is recorded as "nightly".
 */
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { RoomsService } from "../../src/rooms-service";
import { makeOrg, op, principal } from "./world";

describe("N9: RoomsService.setReputation audit source", () => {
  it("records nightly over the service binding only, rpc once the HTTP route is exposed", async () => {
    const a = await makeOrg(["anthropic"], "n9a");
    const b = await makeOrg(["openai"], "n9b");
    const bindingOnly = new RoomsService(createExecutionContext(), { ...env, ROOMS_RPC_TOKEN: undefined });
    expect(await bindingOnly.setReputation(a.org, 0.4, "c:00000000000000e1", op())).toBe(true);
    expect((await principal(a.org).reputationHistory())[0]!.source).toBe("nightly");

    const exposed = new RoomsService(createExecutionContext(), { ...env, ROOMS_RPC_TOKEN: "t".repeat(32) });
    expect(await exposed.setReputation(b.org, 0.4, "c:00000000000000e2", op())).toBe(true);
    expect((await principal(b.org).reputationHistory())[0]!.source).toBe("rpc");
    expect(await principal(b.org).reputation()).toEqual({ score: 0.4, cluster: "c:00000000000000e2" });
  });

  it("with the HTTP route exposed, a computed score with its attestation is nightly; tampered or stale ones are rpc", async () => {
    const c = await makeOrg(["anthropic"], "n9c");
    const svc = new RoomsService(createExecutionContext(), { ...env, ROOMS_RPC_TOKEN: "t".repeat(32) });
    const res = await svc.computeReputation([], [c.org]);
    const v = res[c.org]!;
    expect(v.attest).toMatch(/^\d+\.[0-9a-f]{64}$/);
    expect(await svc.setReputation(c.org, v.score, v.cluster, op(), v.attest)).toBe(true);
    expect((await principal(c.org).reputationHistory())[0]!.source).toBe("nightly");

    // The same attestation does not vouch for a different score.
    expect(await svc.setReputation(c.org, 0.9, v.cluster, op(), v.attest)).toBe(true);
    expect((await principal(c.org).reputationHistory())[0]!.source).toBe("rpc");

    // A stale attestation (older than the TTL) is not accepted.
    const { reputationAttestation, REPUTATION_ATTEST_TTL_MS } = await import("../../src/rooms-service");
    const old = await reputationAttestation(env, c.org, 0.3, v.cluster, Date.now() - REPUTATION_ATTEST_TTL_MS - 1000);
    expect(await svc.setReputation(c.org, 0.3, v.cluster, op(), old!)).toBe(true);
    expect((await principal(c.org).reputationHistory())[0]!.source).toBe("rpc");
  });
});
