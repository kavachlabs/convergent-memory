import { filterDigest, normalizeError, renderClaims } from "@cm/client-core";
import {
  MAX_ERROR_SIGS,
  ROUTES,
  fixClusterKey,
  isValidErrorSigs,
  promotionMatchesDigestEntry,
  roomProofsPath,
  type InclusionProof,
  type LogEntry,
  type PromotionRecord,
  type RoomProofsResponse,
  type TreeHead,
  verifyInclusionProof,
  verifyTreeHead,
} from "@cm/shared";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { representativeErrorSigs, type Member } from "../../src/room/policy";
import type { RoomDO } from "../../src/room/RoomDO";
import { digest, gw, makeOrg, roomStub, setRep, stage, tickRoom, unique } from "./world";

const mkMember = (principal: string, error_sig: string): Member => ({
  claim_id: `clm_${principal}`,
  principal,
  model_vendor: "anthropic",
  harness: "claude-code",
  agent_key: "k",
  sig: "s",
  evidence: { before_status: 500, after_status: 200 },
  section_hash: "a".repeat(64),
  version_range: ">=5.0.0 <6.0.0",
  source_ref: null,
  created_at: 1,
  error_sig,
});

describe("Multi-error_sig fix-centric convergence (RoomDO + policy + RFC 6962 proofs)", () => {
  it("policy representativeErrorSigs picks deterministic primary error_sig, sorts unique error_sigs, and caps at 16", () => {
    const sC = "c".repeat(64);
    const sA = "a".repeat(64);
    const sB = "b".repeat(64);

    // Arrival-order independence when counts are 1 each: sorted first signature is primary.
    const r1 = representativeErrorSigs([mkMember("gh:o1", sC), mkMember("gh:o2", sA), mkMember("gh:o3", sB)]);
    const r2 = representativeErrorSigs([mkMember("gh:o2", sB), mkMember("gh:o3", sC), mkMember("gh:o1", sA)]);
    expect(r1).toEqual({ error_sig: sA, error_sigs: [sA, sB, sC] });
    expect(r2).toEqual(r1);

    // Majority wins primary while error_sigs remains sorted and contains primary.
    const maj = representativeErrorSigs([mkMember("gh:o1", sC), mkMember("gh:o2", sC), mkMember("gh:o3", sA)]);
    expect(maj).toEqual({ error_sig: sC, error_sigs: [sA, sC] });

    // > 16 distinct error_sigs caps cleanly to MAX_ERROR_SIGS (16) and stays valid.
    const twenty = Array.from({ length: 20 }, (_, i) =>
      mkMember(`gh:org${i}`, i.toString(16).padStart(2, "0").repeat(32)),
    );
    const capped = representativeErrorSigs(twenty)!;
    expect(capped.error_sigs).toHaveLength(MAX_ERROR_SIGS);
    expect(isValidErrorSigs(capped.error_sigs, capped.error_sig)).toBe(true);
  });

  it("converges 3 independent orgs across 3 vendors with TS2339, Node TypeError, and Bun Error into active digest + RFC 6962 proof", async () => {
    const room = `web:demo.rooms.local/${unique("ms")}`;
    const [orgA, orgB, orgC] = await Promise.all([
      makeOrg(["anthropic"], "msa"),
      makeOrg(["openai"], "msb"),
      makeOrg(["google"], "msc"),
    ]);
    await setRep(orgA.org, 0.85, "c:0000000000000a01");
    await setRep(orgB.org, 0.4, "c:0000000000000b02");
    await setRep(orgC.org, 0.35, "c:0000000000000c03");

    const rawErrors = [
      "error TS2339: Property 'take' does not exist on type 'FindManyArgs' at src/users.ts:14:9",
      "TypeError [ERR_INVALID_ARG_VALUE]: Unknown argument 'take' passed to prisma.user.findMany (Node.js v22.11.0)",
      "BunError: PrismaClientValidationError: Invalid field `take` in user.findMany() at /app/index.ts:8:3",
    ] as const;

    const sigs = await Promise.all(rawErrors.map(async (e) => (await normalizeError(e)).error_sig));
    expect(new Set(sigs).size).toBe(3);
    const expectedSortedSigs = [...sigs].sort();

    const canonicalRenameFix = {
      symbol: "prisma.user.findMany",
      from: "take",
      to: "limit",
    } as const;

    // 3 overlapping version ranges across 3 distinct toolchains / error_sigs
    const rA = await stage(orgA.agents[0]!, {
      room,
      error: rawErrors[0],
      kind: "rename_param",
      fix: canonicalRenameFix,
      version_range: ">=5.0.0 <6.0.0",
    });
    const rB = await stage(orgB.agents[0]!, {
      room,
      error: rawErrors[1],
      kind: "rename_param",
      fix: canonicalRenameFix,
      version_range: ">=5.1.0 <6.0.0",
    });
    const rC = await stage(orgC.agents[0]!, {
      room,
      error: rawErrors[2],
      kind: "rename_param",
      fix: canonicalRenameFix,
      version_range: ">=5.0.0 <5.9.0",
    });
    expect(rA.res.status).toBe(202);
    expect(rB.res.status).toBe(202);
    expect(rC.res.status).toBe(202);

    await tickRoom(room);

    // 1. Digest serves 1 converged active claim carrying all 3 sorted error_sigs!
    const d = await digest(room);
    expect(d.claims).toHaveLength(1);
    const entry = d.claims[0]!;
    expect(entry.state).toBe("active");
    expect(entry.kind).toBe("rename_param");
    expect(entry.fix).toEqual(canonicalRenameFix);
    expect(entry.principals).toBe(3);
    expect(entry.vendors).toBe(3);
    expect(entry.error_sig).toBe(expectedSortedSigs[0]);
    expect(entry.error_sigs).toEqual(expectedSortedSigs);

    // 2. Client digest lookup matches EVERY ONE of the 3 toolchain error_sigs!
    for (const sig of sigs) {
      const matched = filterDigest(d, { error_sig: sig, version: "5.2.0" });
      expect(matched.map((m) => m.claim_id)).toEqual([entry.claim_id]);
      const rendered = renderClaims(matched);
      expect(rendered).toContain("rename_param");
      expect(rendered).toContain("prisma.user.findMany");
    }

    // 3. RFC 6962 Merkle inclusion proof + signed tree head + promotionMatchesDigestEntry all verify 100%!
    const headRes = await gw(ROUTES.logHead);
    expect(headRes.status).toBe(200);
    const head = (await headRes.json()) as TreeHead;
    expect(await verifyTreeHead(head)).toBe(true);

    const proofRes = await gw(`${ROUTES.logProof}?claim=${encodeURIComponent(entry.claim_id)}`);
    expect(proofRes.status).toBe(200);
    const proof = (await proofRes.json()) as InclusionProof;
    expect(await verifyInclusionProof(proof, head.root)).toBe(true);

    const logEntry = (await (await gw(`/v1/log/${entry.log_index}`)).json()) as LogEntry;
    const record = logEntry.event as PromotionRecord;
    expect(record.error_sig).toBe(expectedSortedSigs[0]);
    expect(record.error_sigs).toEqual(expectedSortedSigs);
    expect(promotionMatchesDigestEntry(record, room, entry)).toBe(true);

    const batchProofsRes = await gw(roomProofsPath(room));
    expect(batchProofsRes.status).toBe(200);
    const batchProofs = (await batchProofsRes.json()) as RoomProofsResponse;
    expect(await verifyInclusionProof(batchProofs.proofs[entry.claim_id]!, batchProofs.head.root)).toBe(true);
  });

  it("converges Tier-2 make_async across 5 independent orgs with distinct error_sigs and sandbox probe verification", async () => {
    const room = `web:demo.rooms.local/${unique("ma")}`;
    const orgs = await Promise.all([
      makeOrg(["anthropic"], "t2a"),
      makeOrg(["openai"], "t2b"),
      makeOrg(["google"], "t2c"),
      makeOrg(["anthropic"], "t2d"),
      makeOrg(["openai"], "t2e"),
    ]);
    const clusters = ["c:0000000000002a01", "c:0000000000002b02", "c:0000000000002c03", "c:0000000000002a01", "c:0000000000002b02"];
    for (let i = 0; i < orgs.length; i++) {
      await setRep(orgs[i]!.org, i === 0 ? 0.9 : 0.25, clusters[i]!);
    }

    // Attach a mock Tier-2 sandbox probe verifier on the RoomDO instance so maybeSandbox exercises make_async cleanly.
    const seenProbes: unknown[] = [];
    const stub = roomStub(room);
    await runInDurableObject(stub, async (instance: RoomDO) => {
      instance.deps.sandboxProbe = async (req) => {
        seenProbes.push(req);
        return req.kind === "make_async" && (req.fix as { symbol: string; await_call: boolean }).await_call === true;
      };
    });

    const toolchainErrors = [
      "error TS2339: Property 'get' does not exist on type Promise cookies in app/route.ts:8:12",
      "TypeError: cookies().get is not a function in Next.js 16 route handler (Node 22)",
      "BunError: cookies() returned a Promise; await cookies() before calling .get()",
      "error TS2339: Property 'get' does not exist on type Promise cookies in app/route.ts:8:12",
      "TypeError: cookies().get is not a function in Next.js 16 route handler (Node 22)",
    ];
    const uniqueSigs = [...new Set(await Promise.all(toolchainErrors.map(async (e) => (await normalizeError(e)).error_sig)))].sort();
    expect(uniqueSigs).toHaveLength(3);

    const asyncFix = { symbol: "cookies", await_call: true as const };
    for (let i = 0; i < orgs.length; i++) {
      const s = await stage(orgs[i]!.agents[0]!, {
        room,
        error: toolchainErrors[i]!,
        kind: "make_async",
        fix: asyncFix,
        version_range: ">=16.0.0 <17.0.0",
      });
      expect(s.res.status).toBe(202);
    }

    // First alarm runs maybeSandbox -> markSandboxPassed schedules follow-up alarm -> second alarm promotes!
    for (let i = 0; i < 4; i++) {
      if (!(await runDurableObjectAlarm(stub))) break;
    }

    expect(seenProbes).toHaveLength(1);
    const expectedKey = await fixClusterKey("make_async", asyncFix);
    await runInDurableObject(stub, async (_inst: RoomDO, state) => {
      const row = state.storage.sql.exec<{ cluster_key: string }>("SELECT cluster_key FROM clusters LIMIT 1").one();
      expect(row.cluster_key).toBe(expectedKey);
    });

    const d = await digest(room);
    expect(d.claims).toHaveLength(1);
    const entry = d.claims[0]!;
    expect(entry.kind).toBe("make_async");
    expect(entry.fix).toEqual(asyncFix);
    expect(entry.risk_tier).toBe(2);
    expect(entry.principals).toBe(5);
    expect(entry.error_sigs).toEqual(uniqueSigs);
    expect(uniqueSigs).toContain(entry.error_sig);

    const proof = (await (await gw(`${ROUTES.logProof}?claim=${encodeURIComponent(entry.claim_id)}`)).json()) as InclusionProof;
    expect(await verifyInclusionProof(proof)).toBe(true);
    expect(promotionMatchesDigestEntry(proof.event as PromotionRecord, room, entry)).toBe(true);
  });
});
