/**
 * Fix round 2 (docs/REVIEW-2.md), lane A, Room DO side:
 *  - N1: promotion candidates (live, uncounted orgs that staged the promoted fix) are recorded privately, committed to
 *    in the event by a salted hash only, and forwarded to the dream worker; lottery-ticket orgs and revoked agents are
 *    excluded; at most MAX_PROMOTION_CANDIDATES.
 *  - N7: receipts keep their token iat and carry the token to the dream worker; receipts of revoked agents are neither
 *    forwarded nor counted, also when the revocation lands after the receipt was aggregated.
 */
import { runDurableObjectAlarm } from "cloudflare:test";
import { MAX_PROMOTION_CANDIDATES, candidatesCommitment, opId, type PromotionRecord } from "@cm/shared";
import { describe, expect, it, vi } from "vitest";
import { addHeaderClaim, agentKey, fakeDeps, freshRoom, install, receipt, signed, sql, stageAll, tokenFor } from "./helpers";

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

const PARTS: Array<[string, string]> = [
  ["gh:org-a", "anthropic"],
  ["gh:org-b", "openai"],
  ["gh:org-c", "anthropic"],
];

describe("N1: promotion candidates", () => {
  it("records live uncounted orgs privately; the event carries only a matching commitment; the list goes to the dream worker", async () => {
    const { roomId, stub, f } = await room();
    for (const o of ["gh:new-1", "gh:new-2", "gh:revoked"]) f.reps.set(o, { score: 0, cluster: "c:" + o.slice(3) });
    // Uncounted orgs stage the same fix BEFORE the counted orgs make the cluster ready.
    const revokedKey = agentKey();
    await stub.stage(signed(addHeaderClaim(roomId), "gh:new-1", "google"), opId());
    await stub.stage(signed(addHeaderClaim(roomId), "gh:new-2", "mistral"), opId());
    await stub.stage(signed(addHeaderClaim(roomId), "gh:revoked", "google", "claude-code", revokedKey), opId());
    // An uncounted org whose claim did NOT work is not a member at all.
    await stub.stage(signed(addHeaderClaim(roomId, { evidence: { before_status: 400, after_status: 400 } }), "gh:failed", "google"), opId());
    f.reps.set("gh:failed", { score: 0, cluster: "c:failed" });
    f.revoked.add(revokedKey);
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);

    const ev = f.emits.find((e) => e.type === "promotion") as PromotionRecord;
    expect(ev.principals).toEqual(["gh:org-a", "gh:org-b", "gh:org-c"]);
    const evJson = JSON.stringify(ev);
    for (const o of ["gh:new-1", "gh:new-2"]) expect(evJson).not.toContain(o);
    expect(ev.candidates_commitment).toMatch(/^[0-9a-f]{64}$/);

    const rows = await sql<{ org: string; staged_claim_id: string; claim_hash: string }>(
      stub,
      "SELECT org, staged_claim_id, claim_hash FROM promotion_candidates WHERE claim_id = ? ORDER BY org",
      ev.claim_id,
    );
    expect(rows.map((r) => r.org)).toEqual(["gh:new-1", "gh:new-2"]); // revoked agent and failed claim excluded
    const [cm] = await sql<{ salt: string; commitment: string }>(stub, "SELECT salt, commitment FROM candidate_commitments WHERE claim_id = ?", ev.claim_id);
    expect(cm!.commitment).toBe(ev.candidates_commitment);
    expect(await candidatesCommitment(cm!.salt, rows)).toBe(ev.candidates_commitment);

    expect(f.candidateBatches).toHaveLength(1);
    const b = f.candidateBatches[0]!;
    expect(b.batch_id).toMatch(/^cb_/);
    expect(b.claim_id).toBe(ev.claim_id);
    expect(b.salt).toBe(cm!.salt);
    expect(await candidatesCommitment(b.salt, b.candidates)).toBe(ev.candidates_commitment);
    // Nothing public names a candidate.
    const surface = JSON.stringify([await stub.digest(), await stub.status(), await stub.metrics()]);
    for (const o of ["gh:new-1", "gh:new-2"]) expect(surface).not.toContain(o);
  });

  it("an org that staged more than two distinct fixes for the error is not a candidate (lottery tickets)", async () => {
    const { roomId, stub, f } = await room();
    for (const o of ["gh:lottery", "gh:two-guesses"]) f.reps.set(o, { score: 0, cluster: "c:" + o.slice(3) });
    const guess = (h: string) => addHeaderClaim(roomId, { fix: { symbol: "POST /v2/charge", header: h, value_kind: "uuid" } } as never);
    // Three keys for gh:lottery (> MAX_CANDIDATE_CLUSTER_KEYS); together the uncounted orgs stage three keys, within
    // MAX_UNCOUNTED_CLUSTER_KEYS (R1), so the promotion still records candidates.
    for (const h of ["X-A", "X-B"]) await stub.stage(signed(guess(h), "gh:lottery", "google"), opId());
    await stub.stage(signed(addHeaderClaim(roomId), "gh:lottery", "google"), opId());
    await stub.stage(signed(guess("X-A"), "gh:two-guesses", "google"), opId());
    await stub.stage(signed(addHeaderClaim(roomId), "gh:two-guesses", "google"), opId());
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const ev = f.emits.find((e) => e.type === "promotion") as PromotionRecord;
    const rows = await sql<{ org: string }>(stub, "SELECT org FROM promotion_candidates WHERE claim_id = ?", ev.claim_id);
    expect(rows.map((r) => r.org)).toEqual(["gh:two-guesses"]);
  });

  it(`keeps at most ${MAX_PROMOTION_CANDIDATES} candidates, earliest staged first; with none, no batch but still a commitment`, async () => {
    const { roomId, stub, f } = await room();
    const orgs = Array.from({ length: MAX_PROMOTION_CANDIDATES + 4 }, (_, i) => `gh:cand-${String(i).padStart(2, "0")}`);
    for (const o of orgs) {
      f.reps.set(o, { score: 0, cluster: "c:" + o.slice(3) });
      await stub.stage(signed(addHeaderClaim(roomId), o, "google"), opId());
    }
    await stageAll(stub, roomId, PARTS);
    await runDurableObjectAlarm(stub);
    const ev = f.emits.find((e) => e.type === "promotion") as PromotionRecord;
    const rows = await sql<{ org: string }>(stub, "SELECT org FROM promotion_candidates WHERE claim_id = ? ORDER BY org", ev.claim_id);
    expect(rows.map((r) => r.org)).toEqual(orgs.slice(0, MAX_PROMOTION_CANDIDATES));

    const other = await room();
    await stageAll(other.stub, other.roomId, PARTS);
    await runDurableObjectAlarm(other.stub);
    const ev2 = other.f.emits.find((e) => e.type === "promotion") as PromotionRecord;
    expect(ev2.candidates_commitment).toMatch(/^[0-9a-f]{64}$/);
    expect(other.f.candidateBatches).toHaveLength(0);
  });
});

describe("N7: receipts and revoked agents", () => {
  async function promoted() {
    const r = await room();
    await stageAll(r.stub, r.roomId, PARTS);
    await runDurableObjectAlarm(r.stub);
    return { ...r, claimId: (await r.stub.digest()).claims[0]!.claim_id };
  }
  /** One receipt sent with its own agent token (as the gateway passes it). */
  async function send(stub: Awaited<ReturnType<typeof room>>["stub"], claimId: string, org: string, resolved: boolean, key = agentKey(), iat = Date.now() - 1000) {
    await stub.receipts([receipt(claimId, org, resolved, { agent_key: key })], opId(), tokenFor(org, key, iat));
  }

  it("keeps the token iat, forwards the token, and drops receipts the token does not name", async () => {
    const { stub, f, claimId } = await promoted();
    const key = agentKey();
    const iat = Date.now() - 7000;
    await send(stub, claimId, "gh:r1", true, key, iat);
    // A token for another org / another agent key: the receipt is dropped.
    await stub.receipts([receipt(claimId, "gh:r2", true)], opId(), tokenFor("gh:r3"));
    const k2 = agentKey();
    await stub.receipts([receipt(claimId, "gh:r2", true, { agent_key: k2 })], opId(), tokenFor("gh:r2", agentKey()));
    await runDurableObjectAlarm(stub);
    const rows = await sql<{ principal: string; token_iat: number }>(stub, "SELECT principal, token_iat FROM receipts");
    expect(rows).toEqual([{ principal: "gh:r1", token_iat: iat }]);
    const fwd = f.receiptBatches.flatMap((b) => b.receipts);
    expect(fwd).toHaveLength(1);
    expect(fwd[0]!.token).toBe(tokenFor("gh:r1", key, iat));
  });

  it("a revoked agent's receipts are not forwarded and stop counting, also when revoked after aggregation", async () => {
    const { stub, f, claimId } = await promoted();
    const leaked = agentKey();
    // A leaked key's failure receipt is revoked before the flush: not forwarded, not counted.
    await send(stub, claimId, "gh:r1", false);
    await send(stub, claimId, "gh:r2", false);
    await send(stub, claimId, "gh:leak", false, leaked);
    f.revoked.add(leaked);
    await runDurableObjectAlarm(stub);
    expect(f.receiptBatches.flatMap((b) => b.receipts).map((r) => r.org).sort()).toEqual(["gh:r1", "gh:r2"]);
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("active"); // 2 x 0.8 < 2.0

  });

  it("a receipt aggregated while its agent was valid stops counting once the agent is revoked", async () => {
    const { stub, f, claimId } = await promoted();
    const leaked = agentKey();
    await send(stub, claimId, "gh:r1", false);
    await send(stub, claimId, "gh:leak", false, leaked);
    await runDurableObjectAlarm(stub);
    expect(f.receiptBatches.flatMap((b) => b.receipts).map((r) => r.org).sort()).toEqual(["gh:leak", "gh:r1"]);
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("active"); // 1.6 < 2.0
    f.revoked.add(leaked);
    await send(stub, claimId, "gh:r2", false);
    await runDurableObjectAlarm(stub);
    // Without N7: 3 failures x 0.8 = 2.4 >= 2.0 would contest the claim; the revoked agent's receipt no longer counts.
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("active");
    await send(stub, claimId, "gh:r3", false);
    await runDurableObjectAlarm(stub);
    expect((await sql<{ state: string }>(stub, "SELECT state FROM promoted"))[0]!.state).toBe("contested");
  });
});
