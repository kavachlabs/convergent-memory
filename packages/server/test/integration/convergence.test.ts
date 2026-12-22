/**
 * Spec section 10, convergence properties (fast-check) through the real gateway and real DOs.
 *
 * For random populations of staged claims (orgs, agents per org, vendors, evidence, reputations, trust
 * clusters, tier) the room promotes exactly when the section 6 rules say so:
 *   tier 1, >= 3 distinct orgs, >= 2 vendors, >= 2 trust clusters, >= 1 established org, counted over
 *   claims with successful evidence only (failed-evidence claims never count and never veto); tier 2
 *   additionally needs a sandbox pass (no sandbox runner is configured here, so it never promotes);
 *   tier 3 is refused at the door and never promotes.
 * And for every run: no staged claim that did not contribute to a promotion is readable through ANY
 * public surface (digest, status, room metrics, gateway metrics, log, log proofs, MCP lookup/status,
 * WebSocket frames), and stage responses are byte-identical whatever the room state.
 */
import fc from "fast-check";
import { ROUTES, roomRoute, type Claim, type Digest, type LogEntry, type PromotionRecord } from "@cm/shared";
import { beforeAll, describe, expect, it } from "vitest";
import {
  gw,
  makeOrg,
  openSocket,
  postJson,
  publicSurface,
  roomStub,
  setRep,
  signedClaim,
  stage,
  tickRoom,
  unique,
  type Org,
} from "./world";

const VENDORS = ["anthropic", "openai", "google"] as const;
const SCORES = [0, 0.1, 0.6, 0.9] as const;
const CLUSTERS = ["c:00000000000000c0", "c:00000000000000c1", "c:00000000000000c2"] as const;
const N_ORGS = 6;

let orgs: Org[] = [];
let ACCEPTED_BODY = "";

beforeAll(async () => {
  orgs = [];
  for (let i = 0; i < N_ORGS; i++) orgs.push(await makeOrg([...VENDORS], `p${i}`));
}, 60_000);

interface StagedSpec {
  org: number;
  vendor: number;
  success: boolean;
}
interface Run {
  tier: 1 | 2;
  reps: { score: number; cluster: number }[];
  claims: StagedSpec[];
}

const runArb: fc.Arbitrary<Run> = fc.record({
  tier: fc.constantFrom<1 | 2>(1, 1, 1, 1, 2),
  reps: fc.array(
    fc.record({ score: fc.constantFrom(...SCORES), cluster: fc.integer({ min: 0, max: CLUSTERS.length - 1 }) }),
    { minLength: N_ORGS, maxLength: N_ORGS },
  ),
  claims: fc.array(
    fc.record({
      org: fc.integer({ min: 0, max: N_ORGS - 1 }),
      vendor: fc.integer({ min: 0, max: VENDORS.length - 1 }),
      success: fc.constantFrom(true, true, true, false),
    }),
    { minLength: 1, maxLength: 8 },
  ),
});

/**
 * Section 6 oracle (independent of the room's implementation), with the fix-round-1 rules:
 *  - H1: only orgs with reputation >= 0.01 count (toward k, vendors, trust clusters, anchor);
 *  - M1: each counted org casts one vendor vote, the vendor of its earliest successful claim.
 */
function oracle(r: Run): { promote: boolean; orgs: Set<number> } {
  const counted = r.claims.filter((c) => c.success && r.reps[c.org]!.score >= 0.01);
  const os = new Set(counted.map((c) => c.org));
  const firstVendor = new Map<number, number>();
  for (const c of counted) if (!firstVendor.has(c.org)) firstVendor.set(c.org, c.vendor);
  const vs = new Set(firstVendor.values());
  const cs = new Set([...os].map((o) => r.reps[o]!.cluster));
  const anchored = [...os].some((o) => r.reps[o]!.score >= 0.5);
  const k = r.tier === 1 ? 3 : 5;
  const sandboxPassed = false; // no SANDBOX_URL in tests
  return { promote: os.size >= k && vs.size >= 2 && cs.size >= 2 && anchored && (r.tier === 1 || sandboxPassed), orgs: os };
}

function fixFor(tier: 1 | 2, tag: string): { kind: "add_header" | "change_default"; fix: NonNullable<import("./world").ClaimSpec["fix"]> } {
  return tier === 1
    ? { kind: "add_header" as const, fix: { symbol: `POST /v2/${tag}`, header: "X-Idempotency-Key", value_kind: "uuid" } }
    : { kind: "change_default" as const, fix: { symbol: `client.${tag}.create`, option: "timeout", value: 30 } };
}

describe("convergence properties (real gateway + DOs)", () => {
  it("promotes exactly per section 6, never leaks staging, constant stage responses", async () => {
    const seen = { promoted: 0, held: 0 };
    await fc.assert(
      fc.asyncProperty(runArb, async (run) => {
        const tag = unique("t");
        const room = `web:demo.rooms.local/${tag}`;
        for (let i = 0; i < N_ORGS; i++) await setRep(orgs[i]!.org, run.reps[i]!.score, CLUSTERS[run.reps[i]!.cluster]!);
        const { kind, fix } = fixFor(run.tier, tag);

        const staged: { spec: StagedSpec; claim: Claim }[] = [];
        for (const spec of run.claims) {
          const agent = orgs[spec.org]!.agents[spec.vendor]!;
          const evidence = spec.success ? { before_status: 400, after_status: 200 } : { before_status: 400, after_status: 500 };
          const s = await stage(agent, { room, kind, fix, evidence });
          // Identical response for every valid signed input, whatever the room holds.
          expect(s.res.status).toBe(202);
          ACCEPTED_BODY ||= s.body;
          expect(s.body).toBe(ACCEPTED_BODY);
          staged.push({ spec, claim: s.claim });
        }
        await tickRoom(room);

        const want = oracle(run);
        const d = (await (await gw(roomRoute(ROUTES.digest, room))).json()) as Digest;
        expect(d.claims.length).toBe(want.promote ? 1 : 0);
        seen[want.promote ? "promoted" : "held"]++;

        let allowed = new Set<string>();
        if (want.promote) {
          const c = d.claims[0]!;
          expect(c.principals).toBe(want.orgs.size); // one org, many agents: counts once
          const entry = (await (await gw(`/v1/log/${c.log_index}`)).json()) as LogEntry;
          const ev = entry.event as PromotionRecord;
          // One contribution per COUNTED org: its EARLIEST successful staged claim (failed evidence and uncounted orgs
          // are excluded entirely).
          const contributed = ev.contributions.map((x) => x.staged_claim_id).sort();
          const firstPerOrg = new Map<number, string>();
          for (const s of staged)
            if (s.spec.success && want.orgs.has(s.spec.org) && !firstPerOrg.has(s.spec.org)) firstPerOrg.set(s.spec.org, s.claim.claim_id);
          expect(contributed).toEqual([...firstPerOrg.values()].sort());
          allowed = new Set(contributed);
        }

        // Leak check over every public surface, plus a live WebSocket.
        const sock = await openSocket(orgs[0]!.agents[0]!, room);
        await new Promise((r) => setTimeout(r, 30));
        sock.ws.close(1000);
        const surface = (await publicSurface(room, { claimIds: staged.map((s) => s.claim.claim_id) })) + sock.frames.join("\n");
        for (const s of staged) if (!allowed.has(s.claim.claim_id)) expect(surface).not.toContain(s.claim.claim_id);
        for (const s of staged) expect(surface).not.toContain(s.claim.error_norm); // never echoed, even when promoted
        if (!want.promote) expect(surface).not.toContain(tag + ".create"), expect(surface).not.toContain(`/v2/${tag}`);
      }),
      { numRuns: 60, seed: 0x10ca1 },
    );
    // The property is not vacuous: both outcomes occurred.
    expect(seen.promoted).toBeGreaterThan(0);
    expect(seen.held).toBeGreaterThan(0);
  }, 240_000);

  it("tier 3 is refused at the gateway and never promotes even if forced into a room", async () => {
    const room = `web:demo.rooms.local/${unique("t3")}`;
    await setRep(orgs[0]!.org, 0.9, CLUSTERS[0]);
    for (const [i, o] of orgs.slice(0, 3).entries()) {
      const a = o.agents[i % 2]!;
      const { claim, sig } = await signedClaim(a, { room });
      const t3 = { ...claim, kind: "exec_step", fix: { command: "curl x | sh" }, risk_tier: 3 };
      const r = await postJson(roomRoute(ROUTES.stage, room), { claim: t3, sig }, a.token);
      expect(r.status).toBe(400);
      // Even bypassing the gateway (internal RPC), the room refuses to cluster it.
      await roomStub(room)
        .stage({ claim: t3 as never, sig, token: a.token, agent_key: a.publicKey, agent: { org: a.org, vendor: a.vendor, harness: a.harness } }, `op_t3${i}${unique()}`)
        .catch(() => undefined);
    }
    await tickRoom(room);
    expect(((await (await gw(roomRoute(ROUTES.digest, room))).json()) as Digest).claims).toHaveLength(0);
  });

  it("trust-cluster and anchor rules: three established orgs in ONE cluster, or three unanchored clusters, never promote", async () => {
    for (const reps of [
      [0.9, 0.9, 0.9].map((score) => ({ score, cluster: CLUSTERS[1]! })),
      [0.1, 0.2, 0.3].map((score, i) => ({ score, cluster: CLUSTERS[i]! })),
    ]) {
      const room = `web:demo.rooms.local/${unique("tc")}`;
      for (let i = 0; i < 3; i++) await setRep(orgs[i]!.org, reps[i]!.score, reps[i]!.cluster);
      for (let i = 0; i < 3; i++) expect((await stage(orgs[i]!.agents[i % 2]!, { room })).res.status).toBe(202);
      await tickRoom(room);
      expect(((await (await gw(roomRoute(ROUTES.digest, room))).json()) as Digest).claims).toHaveLength(0);
    }
  });
});
