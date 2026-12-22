/** RoomsService WorkerEntrypoint (the dream worker's service binding), exercised against real DOs. */
import { exports } from "cloudflare:workers";
import { ROUTES, roomRoute, type Digest } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { gw, makeOrg, op, principal, setRep, stage, tickRoom, unique } from "./world";

const svc = () => (exports as unknown as { RoomsService: import("../../src/rooms-service").RoomsService }).RoomsService;

describe("RoomsService", () => {
  it("computeReputation (EigenTrust over receipt counts) is pure; setReputation writes the Principal DO", async () => {
    const out = await svc().computeReputation([
      { rater: "dns:a.dev", ratee: "dns:b.dev", positive: 5, negative: 0 },
      { rater: "dns:b.dev", ratee: "dns:a.dev", positive: 3, negative: 1 },
      { rater: "bad id", ratee: "dns:a.dev", positive: 9, negative: 0 },
    ]);
    expect(Object.keys(out).sort()).toEqual(["dns:a.dev", "dns:b.dev"]);
    for (const v of Object.values(out)) expect(v.score).toBeGreaterThanOrEqual(0);
    const o = await makeOrg(["anthropic"], "svc");
    expect(await svc().setReputation(o.org, 0.7, "c:00000000000000f1", op())).toBe(true);
    expect(await principal(o.org).reputation()).toEqual({ score: 0.7, cluster: "c:00000000000000f1" });
  });

  it("failureStats is counts-only; retireMerged retires; publishRoot publishes the log head", async () => {
    const room = `web:demo.rooms.local/${unique("svc")}`;
    const orgs = [await makeOrg(["anthropic"], "sa"), await makeOrg(["openai"], "sb"), await makeOrg(["google"], "sc")];
    await setRep(orgs[0]!.org, 0.9, "c:00000000000000f2");
    // H1: only principals with reputation count toward k / trust clusters.
    for (const o of orgs.slice(1)) await setRep(o.org, 0.1, "c:00000000000000f3");
    for (const o of orgs.slice(0, 2)) await stage(o.agents[0]!, { room });
    const stats = await svc().failureStats([room, "not a room"]);
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ room, reports: 2, orgs: 2 });
    expect(JSON.stringify(stats)).not.toContain("dns:");
    await stage(orgs[2]!.agents[0]!, { room });
    await tickRoom(room);
    await svc().warmDigest(room);
    const d = (await (await gw(roomRoute(ROUTES.digest, room))).json()) as Digest;
    expect(d.claims).toHaveLength(1);
    expect(await svc().retireMerged(room, d.claims[0]!.section_hash, op())).toBe(1);
    expect(((await (await gw(roomRoute(ROUTES.digest, room))).json()) as Digest).claims).toHaveLength(0);
    const root = await svc().publishRoot();
    expect(root.head.tree_size).toBeGreaterThan(0);
    expect(JSON.parse(root.payload)).toMatchObject({ tree_size: root.head.tree_size, root: root.head.root });
  });

  it("N5: every listed principal gets an explicit score, so a removed founder / overridden org without edges is zeroed", async () => {
    const { createExecutionContext } = await import("cloudflare:test");
    const { env } = await import("cloudflare:workers");
    const { RoomsService } = await import("../../src/rooms-service");
    const before = new RoomsService(createExecutionContext(), { ...env, FOUNDING_PRINCIPALS: "dns:old-founder.dev dns:f.dev" });
    expect((await before.computeReputation([]))["dns:old-founder.dev"]!.score).toBe(1);
    const after = new RoomsService(createExecutionContext(), { ...env, FOUNDING_PRINCIPALS: "dns:f.dev" });
    // Without the list the old founder is simply absent (and would keep its stored 1.0).
    expect(await after.computeReputation([])).not.toHaveProperty("dns:old-founder.dev");
    const out = await after.computeReputation([], ["dns:old-founder.dev", "dns:overridden.dev", "not an org"]);
    expect(out["dns:old-founder.dev"]!.score).toBe(0);
    expect(out["dns:overridden.dev"]!.score).toBe(0);
    expect(out["dns:f.dev"]!.score).toBe(1);
    expect(out).not.toHaveProperty("not an org");
  });

  it("N7: orgPublicKeys serves bound org keys (null for unknown orgs)", async () => {
    const o = await makeOrg(["anthropic"], "pk");
    const keys = await svc().orgPublicKeys([o.org, "dns:nobody-here.dev", "bad id"]);
    expect(keys[o.org]).toBe((await principal(o.org).info()).pubkey);
    expect(typeof keys[o.org]).toBe("string");
    expect(keys["dns:nobody-here.dev"]).toBeNull();
    expect(keys).not.toHaveProperty("bad id");
  });
});
