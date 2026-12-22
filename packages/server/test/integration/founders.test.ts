/**
 * Founders bootstrap (review H5, FOUNDING_PRINCIPALS) end to end, WITHOUT any operator reputation override:
 *
 *   1. the dream worker's nightly reputation job (packages/dream nightlyReputation) runs with ZERO receipt edges;
 *      RoomsService.computeReputation seeds EigenTrust with FOUNDING_PRINCIPALS, so each founder gets the founding
 *      floor (>= ESTABLISHED) in its own singleton trust cluster, written through RoomsService.setReputation ("nightly");
 *   2. a tier-1 cluster then promotes with founders as anchors and as the scored (counted) orgs;
 *   3. the promotion event and the forwarded receipts go into the dream graph, and the next nightly run scores from
 *      real edges.
 *
 * Fix round 2 (review N1): non-founders earn reputation. An org that is live but not yet counted and staged the fix
 * before promotion is recorded PRIVATELY by the room as a promotion candidate (never served or counted; the event
 * carries only a salted commitment), forwarded to the dream worker (POST /candidates) as co_converged edges, and rated
 * by later receipts with a discounted share. Trusted (founder) receipts lift it above the counted floor; zero-trust
 * (Sybil) receipts lift nobody, and an org spraying guesses for one error is never a candidate.
 */
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ESTABLISHED, K, type CandidateBatch, type LogEntry, type ReceiptBatch } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { MemoryGraphStore } from "../../../dream/src/graph/memory";
import { ingestCandidates, ingestEvent, ingestReceipts } from "../../../dream/src/graph/ingest";
import { nightlyReputation } from "../../../dream/src/jobs/reputation";
import { candidateCommitmentOf, parseCandidateBatch, verifyReceiptBatch } from "../../../dream/src/receipts";
import { COUNTED_SCORE_FLOOR } from "../../src/room/policy";
import { RoomsService } from "../../src/rooms-service";
import type { RoomDO } from "../../src/room/RoomDO";
import { digest, gw, makeOrg, principal, roomStub, sendReceipts, signedReceipt, stage, tickRoom, unique, type Org } from "./world";

/** The dream side of the pipeline against the real RoomsService (FOUNDING_PRINCIPALS = founders). */
function dreamFor(founders: Org[]) {
  const svc = new RoomsService(createExecutionContext(), { ...env, FOUNDING_PRINCIPALS: founders.map((f) => f.org).join(",") });
  const store = new MemoryGraphStore();
  const nightly = (day: string) =>
    nightlyReputation({
      store,
      day,
      computeReputation: (edges, principals) => svc.computeReputation(edges, principals),
      setReputation: async (org, score, cluster, opId) => {
        if (!(await svc.setReputation(org, score, cluster, opId))) throw new Error("setReputation refused");
      },
    });
  return { svc, store, nightly };
}

/** Capture what the room forwards to the dream worker (POST /receipts and POST /candidates). */
async function capture(room: string) {
  const receipts: ReceiptBatch[] = [];
  const candidates: CandidateBatch[] = [];
  await runInDurableObject(roomStub(room), (i: RoomDO) => {
    i.deps = { ...i.deps, emitReceipts: async (b) => void receipts.push(b), emitCandidates: async (b) => void candidates.push(b) };
  });
  return { receipts, candidates };
}

describe("founders bootstrap without an operator override", () => {
  it("nightly job with zero edges scores the founders; a tier-1 claim promotes with founder anchors; receipts feed the graph", async () => {
    const f1 = await makeOrg(["anthropic"], "fa");
    const f2 = await makeOrg(["openai"], "fb");
    const f3 = await makeOrg(["anthropic"], "fc");
    const outsider = await makeOrg(["google"], "fn");
    const founders = [f1, f2, f3].map((o) => o.org);
    expect(founders.length).toBe(K[1]);

    // The dream worker's job, against the real RoomsService with FOUNDING_PRINCIPALS set (comma and whitespace).
    const svc = new RoomsService(createExecutionContext(), { ...env, FOUNDING_PRINCIPALS: `${f1.org},${f2.org} ${f3.org}` });
    const store = new MemoryGraphStore();
    const nightly = (day: string) =>
      nightlyReputation({
        store,
        day,
        computeReputation: (edges, principals) => svc.computeReputation(edges, principals),
        setReputation: async (org, score, cluster, opId) => {
          if (!(await svc.setReputation(org, score, cluster, opId))) throw new Error("setReputation refused");
        },
      });

    const run1 = await nightly("2026-12-14");
    expect(run1.edges).toBe(0);
    expect(run1.updated.sort()).toEqual([...founders].sort());
    const clusters = new Set<string>();
    for (const org of founders) {
      const rep = await principal(org).reputation();
      expect(rep.score).toBeGreaterThanOrEqual(ESTABLISHED);
      clusters.add(rep.cluster);
      // Audited as a nightly write; there is no operator ("admin") write anywhere.
      const hist = await principal(org).reputationHistory();
      expect(hist.map((h) => h.source)).toEqual(["nightly"]);
    }
    expect(clusters.size).toBe(3); // singleton trust clusters
    expect((await principal(outsider.org).reputation()).score).toBe(0);

    // Tier-1 convergence: three founders (2 vendors, 3 trust clusters) plus an unscored outsider that staged the same fix.
    // R1 (review 3): a candidate graduates only with trusted confirmations from two trust clusters over two claims, so
    // the same convergence happens in two rooms.
    const rooms = [`web:demo.rooms.local/${unique("founders")}`, `web:demo.rooms.local/${unique("second")}`];
    let ingested = 0;
    for (const room of rooms) {
      const fwd = await capture(room);
      for (const o of [f1, f2, f3, outsider]) expect((await stage(o.agents[0]!, { room })).res.status).toBe(202);
      await tickRoom(room);
      const d = await digest(room);
      expect(d.claims).toHaveLength(1);
      const claim = d.claims[0]!;
      expect(claim.principals).toBe(3);
      const entry = (await (await gw(`/v1/log/${claim.log_index}`)).json()) as LogEntry;
      expect(entry.event.type).toBe("promotion");
      const ev = entry.event as Extract<LogEntry["event"], { type: "promotion" }>;
      expect(ev.contributions.map((c) => c.org).sort()).toEqual([...founders].sort());
      expect(ev.principals).not.toContain(outsider.org); // score 0: not counted (H1)
      // N1: the outsider is a PRIVATE promotion candidate: not in the event, which carries only a commitment.
      expect(JSON.stringify(entry)).not.toContain(outsider.org);
      expect(ev.candidates_commitment).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(d)).not.toContain(outsider.org);
      expect(fwd.candidates).toHaveLength(1);
      expect(fwd.candidates[0]!.candidates.map((c) => c.org)).toEqual([outsider.org]);

      // Receipts from two founders and the outsider; the room forwards them with their agent tokens.
      for (const o of [f1, f2, outsider]) {
        const r = await sendReceipts(o.agents[0]!, room, [await signedReceipt(o.agents[0]!, claim.claim_id, true)]);
        expect(r.status).toBe(200);
      }
      await tickRoom(room);
      expect(fwd.receipts.length).toBeGreaterThan(0);
      // The dream worker's own checks: the event against the log, the candidates against the commitment, every receipt's
      // agent signature AND org-signed agent token (N7 / C1 residual).
      expect(await ingestEvent(store, ev, { log_index: entry.index })).toEqual({ applied: true });
      const cb = parseCandidateBatch(JSON.parse(JSON.stringify(fwd.candidates[0])))!;
      expect(await ingestCandidates(store, cb.claim_id, await candidateCommitmentOf(cb), cb.candidates.map((c) => c.org))).toEqual({
        applied: true,
        edges: 1,
      });
      for (const b of fwd.receipts) {
        expect(b.receipts.every((r) => typeof r.token === "string")).toBe(true);
        const v = await verifyReceiptBatch(b, Date.now(), (orgs) => svc.orgPublicKeys(orgs));
        expect(v.dropped).toBe(0);
        ingested += await ingestReceipts(store, v.records);
      }
    }
    expect(ingested).toBe(6);

    // Next night: founders' receipts rate the counted founders AND (discounted) the candidate.
    const run2 = await nightly("2026-12-15");
    expect(run2.edges).toBeGreaterThan(0);
    for (const org of founders) expect((await principal(org).reputation()).score).toBeGreaterThanOrEqual(ESTABLISHED);
    // N1: the outsider staged a correct fix before promotion and trusted orgs confirmed it: it now counts.
    const out = await principal(outsider.org).reputation();
    expect(out.score).toBeGreaterThanOrEqual(COUNTED_SCORE_FLOOR);
    expect(out.score).toBeLessThan(ESTABLISHED);
    for (const org of [...founders, outsider.org])
      expect((await principal(org).reputationHistory()).every((h) => h.source === "nightly")).toBe(true);

    // Graduation: on the next convergence the former candidate is a counted contributor.
    const room2 = `web:demo.rooms.local/${unique("g")}`;
    await capture(room2);
    for (const o of [f1, f2, outsider]) expect((await stage(o.agents[0]!, { room: room2 })).res.status).toBe(202);
    await tickRoom(room2);
    const d2 = await digest(room2);
    expect(d2.claims).toHaveLength(1);
    const e2 = (await (await gw(`/v1/log/${d2.claims[0]!.log_index}`)).json()) as LogEntry;
    expect((e2.event as Extract<LogEntry["event"], { type: "promotion" }>).principals).toContain(outsider.org);
  });

  it("Sybil: zero-trust raters do not lift a candidate; a lottery-ticket org is never a candidate", async () => {
    const f = [await makeOrg(["anthropic"], "sa"), await makeOrg(["openai"], "sb"), await makeOrg(["anthropic"], "sc")];
    const honest = await makeOrg(["google"], "sh");
    const lottery = await makeOrg(["google"], "sl");
    const sybils = [await makeOrg(["mistral"], "sy"), await makeOrg(["mistral"], "sz")];
    const { svc, store, nightly } = dreamFor(f);
    await nightly("2026-12-14");

    const room = `web:demo.rooms.local/${unique("sybil")}`;
    const fwd = await capture(room);
    // The lottery org sprays two different guesses for the same error before also staging the right fix: three keys,
    // more than MAX_CANDIDATE_CLUSTER_KEYS. (Together the uncounted orgs stay within MAX_UNCOUNTED_CLUSTER_KEYS, so the
    // promotion still has candidates; review3-r1.test.ts covers the per-error_sig rule.)
    for (const h of ["X-Guess-One", "X-Guess-Two"])
      expect((await stage(lottery.agents[0]!, { room, fix: { symbol: "POST /v2/charge", header: h, value_kind: "uuid" } })).res.status).toBe(202);
    for (const o of [...f, honest, lottery]) expect((await stage(o.agents[0]!, { room })).res.status).toBe(202);
    await tickRoom(room);
    const d = await digest(room);
    const promoted = d.claims.find((c) => c.principals === 3)!;
    expect(promoted).toBeDefined();
    const entry = (await (await gw(`/v1/log/${promoted.log_index}`)).json()) as LogEntry;
    const ev = entry.event as Extract<LogEntry["event"], { type: "promotion" }>;
    expect(fwd.candidates).toHaveLength(1);
    expect(fwd.candidates[0]!.candidates.map((c) => c.org)).toEqual([honest.org]); // lottery org excluded
    await ingestEvent(store, ev, { log_index: entry.index });
    const cb = fwd.candidates[0]!;
    expect((await ingestCandidates(store, cb.claim_id, await candidateCommitmentOf(cb), [honest.org])).applied).toBe(true);

    // Only the zero-trust Sybil orgs confirm the claim.
    for (const s of sybils) {
      const r = await sendReceipts(s.agents[0]!, room, [await signedReceipt(s.agents[0]!, promoted.claim_id, true)]);
      expect(r.status).toBe(200);
    }
    await tickRoom(room);
    for (const b of fwd.receipts) {
      const v = await verifyReceiptBatch(b, Date.now(), (orgs) => svc.orgPublicKeys(orgs));
      await ingestReceipts(store, v.records);
    }
    const run = await nightly("2026-12-15");
    expect(run.edges).toBeGreaterThan(0);
    expect((await principal(honest.org).reputation()).score).toBe(0);
    expect((await principal(lottery.org).reputation()).score).toBe(0);
    for (const s of sybils) expect((await principal(s.org).reputation()).score).toBe(0);
  });
});
