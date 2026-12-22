/**
 * Review 3, R1 (docs/REVIEW-3.md), Room DO side: free Sybil orgs must not graduate through the candidate path.
 *  - orgs sharing a registrable domain (independenceKey) count once toward k, and share one socket cap;
 *  - at most one promotion candidate per registrable domain (the earliest staging), none sharing a counted org's domain;
 *  - lottery rule per error_sig: uncounted orgs staging more than MAX_UNCOUNTED_CLUSTER_KEYS keys switch candidacy off;
 *  - enumerable fix kinds (min_version) have no candidates;
 *  - promoted_keys: a key staged at or after its first promotion (the fix was public) earns no candidacy.
 * Blind staging is unchanged: every stage below answers 202 / accepted, and status/digest/metrics never name candidates.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  INTERNAL_HEADERS,
  K,
  MAX_UNCOUNTED_CLUSTER_KEYS,
  candidatesCommitment,
  opId,
  type Claim,
  type PromotionRecord,
} from "@cm/shared";
import { describe, expect, it, vi } from "vitest";
import type { RoomDO } from "../../src/room/RoomDO";
import { readyToPromote, type Member } from "../../src/room/policy";
import { SCHEMA_VERSION, migrate } from "../../src/room/schema";
import { addHeaderClaim, agentKey, fakeDeps, freshRoom, install, signed, sql, stageAll } from "./helpers";

vi.mock("../../src/adapters/cache", () => ({ purgeDigest: vi.fn(async () => {}) }));
vi.mock("../../src/adapters/events", () => ({
  emitEvent: vi.fn(async () => {}),
  emitReceipts: vi.fn(async () => {}),
  emitCandidates: vi.fn(async () => {}),
}));

async function room() {
  const { roomId, stub } = freshRoom();
  const f = fakeDeps();
  await install(stub, f);
  return { roomId, stub, f };
}

/** Next millisecond: staged rows are ordered by (created_at, claim_id). */
const tick = () => new Promise((r) => setTimeout(r, 3));

const PARTS: Array<[string, string]> = [
  ["gh:org-a", "anthropic"],
  ["gh:org-b", "openai"],
  ["gh:org-c", "anthropic"],
];

const zero = (f: ReturnType<typeof fakeDeps>, ...orgs: string[]) => {
  for (const o of orgs) f.reps.set(o, { score: 0, cluster: "c:" + o.replace(/[^a-z0-9]/g, "") });
};

async function stageOk(stub: DurableObjectStub<RoomDO>, claim: Claim, org: string, vendor = "google") {
  expect(await stub.stage(signed(claim, org, vendor), opId())).toEqual({ accepted: true });
}

async function candidatesOf(stub: DurableObjectStub<RoomDO>, claimId: string): Promise<string[]> {
  return (await sql<{ org: string }>(stub, "SELECT org FROM promotion_candidates WHERE claim_id = ? ORDER BY org", claimId)).map((r) => r.org);
}

const promotions = (f: ReturnType<typeof fakeDeps>) => f.emits.filter((e) => e.type === "promotion") as PromotionRecord[];

describe("R1: orgs sharing a registrable domain count once toward k", () => {
  it("readyToPromote: one anchor plus two counted sibling subdomains is not k = 3", () => {
    const m = (principal: string, vendor: string): Member => ({
      claim_id: "clm_" + principal,
      principal,
      model_vendor: vendor,
      harness: "claude-code",
      agent_key: "k",
      sig: "s",
      evidence: { before_status: 400, after_status: 200 },
      section_hash: "a".repeat(64),
      version_range: ">=5.0.0 <6",
      source_ref: null,
      created_at: 1,
    });
    const reps = new Map([
      ["dns:anchor.dev", { score: 1, cluster: "c:anchor" }],
      ["dns:a1.attacker.com", { score: 0.05, cluster: "c:a1" }],
      ["dns:a2.attacker.com", { score: 0.05, cluster: "c:a2" }],
      ["gh:honest", { score: 0.05, cluster: "c:h" }],
    ]);
    const input = { risk_tier: 1 as const, sandbox_passed: false, fix_allowed: true };
    const sybil = [m("dns:anchor.dev", "anthropic"), m("dns:a1.attacker.com", "openai"), m("dns:a2.attacker.com", "google")];
    const r = readyToPromote(input, sybil, reps);
    expect(r.orgs).toHaveLength(3);
    expect(r.independent).toBe(2);
    expect(r.ready).toBe(false);
    expect(readyToPromote(input, [...sybil, m("gh:honest", "openai")], reps)).toMatchObject({ independent: 3, ready: true });
  });

  it("the room does not promote anchor + siblings, and promotes once a third independent org joins", async () => {
    const { roomId, stub, f } = await room();
    await stageAll(stub, roomId, [
      ["dns:anchor.dev", "anthropic"],
      ["dns:a1.attacker.com", "openai"],
      ["dns:a2.attacker.com", "google"],
      ["dns:attacker.com", "mistral"],
    ]);
    await runDurableObjectAlarm(stub);
    expect(promotions(f)).toHaveLength(0);
    expect((await stub.digest()).claims).toHaveLength(0);
    await stageAll(stub, roomId, [["gh:org-b", "openai"]]);
    await runDurableObjectAlarm(stub);
    expect(promotions(f)).toHaveLength(1);
    expect(K[1]).toBe(3);
  });

  it("sibling subdomain orgs share one socket cap", async () => {
    const { roomId, stub } = await room();
    await stageOk(stub, addHeaderClaim(roomId), "gh:org-a"); // binds the room id
    await runInDurableObject(stub, (inst: RoomDO) => {
      inst.socketCapPerOrg = 2;
    });
    const headers = (org: string) => ({
      Upgrade: "websocket",
      [INTERNAL_HEADERS.room]: roomId,
      [INTERNAL_HEADERS.verifiedOrg]: org,
      [INTERNAL_HEADERS.verifiedHarness]: "claude-code",
      [INTERNAL_HEADERS.verifiedVendor]: "anthropic",
      [INTERNAL_HEADERS.verifiedAgentKey]: agentKey(),
      [INTERNAL_HEADERS.verifiedIat]: String(Date.now()),
      [INTERNAL_HEADERS.verifiedExp]: String(Date.now() + 3600_000),
      [INTERNAL_HEADERS.client]: "mcp",
    });
    const open: WebSocket[] = [];
    for (const org of ["dns:s1.attacker.com", "dns:s2.attacker.com"]) {
      const r = await stub.fetch("https://room.internal/ws", { headers: headers(org) });
      expect(r.status).toBe(101);
      r.webSocket!.accept();
      open.push(r.webSocket!);
    }
    expect((await stub.fetch("https://room.internal/ws", { headers: headers("dns:s3.attacker.com") })).status).toBe(429);
    const other = await stub.fetch("https://room.internal/ws", { headers: headers("dns:other.dev") });
    expect(other.status).toBe(101);
    other.webSocket!.accept();
    for (const w of [...open, other.webSocket!]) w.close(1000);
  });
});

describe("R1: candidacy", () => {
  it("one candidate per registrable domain (the earliest staging); none sharing a counted org's domain", async () => {
    const { roomId, stub, f } = await room();
    const parts: Array<[string, string]> = [
      ["dns:founder-a.dev", "anthropic"],
      ["gh:org-b", "openai"],
      ["gh:org-c", "anthropic"],
    ];
    const uncounted = ["dns:s2.attacker.com", "dns:s1.attacker.com", "dns:attacker.com", "dns:x.founder-a.dev", "gh:honest"];
    zero(f, ...uncounted);
    for (const o of uncounted) {
      await stageOk(stub, addHeaderClaim(roomId), o);
      await tick();
    }
    await stageAll(stub, roomId, parts);
    await runDurableObjectAlarm(stub);
    const [ev] = promotions(f);
    expect(ev!.principals).toEqual(["dns:founder-a.dev", "gh:org-b", "gh:org-c"]);
    const cands = await candidatesOf(stub, ev!.claim_id);
    // s2 staged first among the attacker.com orgs; x.founder-a.dev shares the counted founder's domain.
    expect(cands).toEqual(["dns:s2.attacker.com", "gh:honest"]);
    // The commitment covers exactly the recorded list.
    const [cm] = await sql<{ salt: string }>(stub, "SELECT salt FROM candidate_commitments WHERE claim_id = ?", ev!.claim_id);
    const rows = await sql<{ org: string; claim_hash: string }>(stub, "SELECT org, claim_hash FROM promotion_candidates WHERE claim_id = ?", ev!.claim_id);
    expect(await candidatesCommitment(cm!.salt, rows)).toBe(ev!.candidates_commitment);
    expect(f.candidateBatches[0]!.candidates.map((c) => c.org).sort()).toEqual(cands);
  });

  it(`lottery per error_sig: uncounted orgs staging more than ${MAX_UNCOUNTED_CLUSTER_KEYS} keys switch candidacy off`, async () => {
    const { roomId, stub, f } = await room();
    const guess = (h: string) => addHeaderClaim(roomId, { fix: { symbol: "POST /v2/charge", header: h, value_kind: "uuid" } } as never);
    // One guess each from separate (free) orgs: no single org exceeds MAX_CANDIDATE_CLUSTER_KEYS.
    const sybils = ["gh:syb-1", "gh:syb-2", "gh:syb-3", "gh:syb-4"];
    zero(f, ...sybils);
    await stageOk(stub, addHeaderClaim(roomId), sybils[0]!); // the right fix
    for (const [i, h] of ["X-A", "X-B", "X-C"].entries()) await stageOk(stub, guess(h), sybils[i + 1]!);
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const [ev] = promotions(f);
    expect(await candidatesOf(stub, ev!.claim_id)).toEqual([]);
    expect(f.candidateBatches).toHaveLength(0);
    // Still a commitment (to the empty list), so the log does not reveal that candidacy was switched off.
    const [cm] = await sql<{ salt: string }>(stub, "SELECT salt FROM candidate_commitments WHERE claim_id = ?", ev!.claim_id);
    expect(await candidatesCommitment(cm!.salt, [])).toBe(ev!.candidates_commitment);
  });

  it("the lottery rule counts only UNCOUNTED orgs: a counted org's alternative fixes do not switch candidacy off", async () => {
    const { roomId, stub, f } = await room();
    const guess = (h: string) => addHeaderClaim(roomId, { fix: { symbol: "POST /v2/charge", header: h, value_kind: "uuid" } } as never);
    zero(f, "gh:honest");
    await stageOk(stub, addHeaderClaim(roomId), "gh:honest");
    // gh:org-d is counted (fake default 0.8) but not in the promoted cluster; it tried four other fixes.
    for (const h of ["X-A", "X-B", "X-C", "X-D"]) await stageOk(stub, guess(h), "gh:org-d");
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const ev = promotions(f).find((e) => e.principals.includes("gh:org-a"))!;
    expect(await candidatesOf(stub, ev.claim_id)).toEqual(["gh:honest"]);
  });

  it("enumerable fix kinds (min_version) have no candidates", async () => {
    const roomId = `pkg:npm/acme-r1-${Date.now().toString(36)}`;
    const stub = env.ROOM.get(env.ROOM.idFromName(roomId)) as DurableObjectStub<RoomDO>;
    const f = fakeDeps();
    f.sandboxPass = true;
    await install(stub, f);
    const own = roomId.slice("pkg:npm/".length);
    const dep = (r: string) =>
      addHeaderClaim(r, { kind: "min_version", fix: { target: "dependency", name: own, version: "2.0.0" }, risk_tier: 2 } as Partial<Claim>);
    zero(f, "gh:guesser");
    await stageOk(stub, dep(roomId), "gh:guesser");
    const five = ["a", "b", "c", "d", "e"].map((x, i) => [`gh:org-${x}`, i % 2 ? "openai" : "anthropic"] as [string, string]);
    await stageAll(stub, roomId, five, dep);
    await runDurableObjectAlarm(stub);
    if (promotions(f).length === 0) {
      await sql(stub, "UPDATE clusters SET dirty = 1");
      await runDurableObjectAlarm(stub);
    }
    const [ev] = promotions(f);
    expect(ev?.kind).toBe("min_version");
    expect(await candidatesOf(stub, ev!.claim_id)).toEqual([]);
    expect(f.candidateBatches).toHaveLength(0);
  });

  it("a key staged after it was first promoted (copied from the log) earns no candidacy; earlier stagings still do", async () => {
    const { roomId, stub, f } = await room();
    const v6 = (r: string) => addHeaderClaim(r, { version_range: ">=6.0.0 <7" });
    zero(f, "gh:early", "gh:copier");
    // gh:early staged the fix for 6.x BEFORE the key's first promotion (on 5.x); it lands in a separate cluster.
    await stageOk(stub, v6(roomId), "gh:early");
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const first = promotions(f)[0]!;
    expect(await candidatesOf(stub, first.claim_id)).toEqual([]);
    const [pk] = await sql<{ cluster_key: string; first_promoted_at: number }>(stub, "SELECT cluster_key, first_promoted_at FROM promoted_keys");
    expect(pk!.first_promoted_at).toBe(first.at);
    await tick();
    // The fix is public now; gh:copier stages it for 6.x, then the counted orgs converge there too.
    await stageOk(stub, v6(roomId), "gh:copier");
    await stageAll(stub, roomId, PARTS, v6);
    await runDurableObjectAlarm(stub);
    const second = promotions(f)[1]!;
    expect(second.version_range).toContain("6.0.0");
    expect(await candidatesOf(stub, second.claim_id)).toEqual(["gh:early"]);
    // Unchanged: promoting the same key again keeps the FIRST promotion time.
    expect((await sql<{ n: number }>(stub, "SELECT COUNT(*) AS n FROM promoted_keys"))[0]!.n).toBe(1);
    expect((await sql<{ t: number }>(stub, "SELECT first_promoted_at AS t FROM promoted_keys"))[0]!.t).toBe(first.at);
    // Nothing public names a candidate or reads the new table.
    const surface = JSON.stringify([await stub.digest(), await stub.status(), await stub.metrics()]);
    for (const o of ["gh:early", "gh:copier"]) expect(surface).not.toContain(o);
  });

  it("schema v7 migration backfills promoted_keys from earlier promotions", async () => {
    const { roomId, stub, f } = await room();
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const ev = promotions(f)[0]!;
    await runInDurableObject(stub, (_i, st) => {
      st.storage.sql.exec(`DROP TABLE promoted_keys`);
      st.storage.sql.exec(`UPDATE meta SET v = '6' WHERE k = 'schema_version'`);
      expect(migrate(st.storage.sql)).toBe(true);
      const rows = st.storage.sql.exec<{ first_promoted_at: number }>(`SELECT first_promoted_at FROM promoted_keys`).toArray();
      expect(rows.map((r) => r.first_promoted_at)).toEqual([ev.at]);
      expect(st.storage.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = 'schema_version'`).one().v).toBe(String(SCHEMA_VERSION));
    });
    expect(SCHEMA_VERSION).toBe(9);
  });
});
