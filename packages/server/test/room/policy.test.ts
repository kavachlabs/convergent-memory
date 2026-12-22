import { describe, expect, it } from "vitest";
import {
  aggregateReceipts,
  cheapChecks,
  mode,
  nextStateFromReceipts,
  readyToPromote,
  representativeSourceRef,
  type Member,
} from "../../src/room/policy";

const m = (principal: string, vendor: string, over: Partial<Member> = {}): Member => ({
  claim_id: "clm_" + principal,
  principal,
  model_vendor: vendor,
  harness: "h",
  agent_key: "k",
  sig: "s",
  evidence: { before_status: 400, after_status: 200 },
  section_hash: "a",
  version_range: ">=1.0.0 <2",
  source_ref: null,
  created_at: 0,
  ...over,
});

describe("policy", () => {
  it("readyToPromote applies every rule", () => {
    const ms = [m("o1", "v1"), m("o2", "v2"), m("o3", "v1")];
    const reps = new Map([
      ["o1", { score: 0.6, cluster: "a" }],
      ["o2", { score: 0.1, cluster: "b" }],
      ["o3", { score: 0.1, cluster: "b" }],
    ]);
    expect(readyToPromote({ risk_tier: 1, sandbox_passed: false, fix_allowed: true }, ms, reps).ready).toBe(true);
    expect(readyToPromote({ risk_tier: 2, sandbox_passed: true, fix_allowed: true }, ms, reps).ready).toBe(false); // k=5
    expect(readyToPromote({ risk_tier: 3, sandbox_passed: true, fix_allowed: true }, ms, reps).ready).toBe(false);
    const missing = new Map(reps);
    missing.delete("o3");
    expect(readyToPromote({ risk_tier: 1, sandbox_passed: false, fix_allowed: true }, ms, missing).ready).toBe(false);
    const malformed = new Map(reps).set("o2", { score: 2, cluster: "b" });
    expect(readyToPromote({ risk_tier: 1, sandbox_passed: false, fix_allowed: true }, ms, malformed).ready).toBe(false);
    // Failed-evidence members neither count nor veto (decision 8a).
    const failed = m("o4", "v3", { evidence: { before_status: 400, after_status: 404 } });
    const withFailed = cheapChecks({ risk_tier: 1, sandbox_passed: false, fix_allowed: true }, [...ms, failed]);
    expect(withFailed.ok).toBe(true);
    expect(withFailed.orgs).toEqual(["o1", "o2", "o3"]);
    expect(withFailed.vendors).toEqual(["v1", "v2"]);
    expect(cheapChecks({ risk_tier: 1, sandbox_passed: false, fix_allowed: true }, [ms[0]!, ms[1]!, failed]).ok).toBe(false);
    expect(cheapChecks({ risk_tier: 1, sandbox_passed: false, fix_allowed: true }, ms.map((x) => ({ ...x, evidence: failed.evidence }))).success).toBe(false);
  });

  it("mode breaks ties by first occurrence; source_ref needs two orgs", () => {
    expect(mode(["x", "y", "y", "x"])).toBe("x");
    expect(representativeSourceRef([m("o1", "v", { source_ref: "/a" }), m("o1", "v", { source_ref: "/a" })])).toBeUndefined();
    expect(representativeSourceRef([m("o1", "v", { source_ref: "/a" }), m("o2", "v", { source_ref: "/a" })])).toBe("/a");
  });

  it("aggregates the latest receipt per org and env inside the version range", () => {
    const r = (principal: string, resolved: boolean, at: number, version = "1.2.0", env_hash = "e1") => ({
      principal,
      resolved,
      version,
      env_hash,
      weight: 1,
      at,
    });
    const agg = aggregateReceipts(">=1.0.0 <2", [r("a", false, 1), r("a", true, 2), r("b", false, 1), r("c", false, 1, "3.0.0")]);
    // One org's success does not qualify e1 as a success environment (H2: needs two orgs and minimum weight).
    expect(agg).toEqual({ failure: 1, total: 2, success_envs: [] });
    // One org reporting failures from many environments still counts once (weight <= 1).
    const many = aggregateReceipts(">=1.0.0 <2", ["e1", "e2", "e3", "e4"].map((e, i) => r("x", false, i, "1.2.0", e)));
    expect(many).toEqual({ failure: 1, total: 1, success_envs: [] });
    expect(nextStateFromReceipts("active", { failure: 2, total: 4, success_envs: [] })).toBe("contested");
    expect(nextStateFromReceipts("active", { failure: 2, total: 5, success_envs: [] })).toBe("active");
    expect(nextStateFromReceipts("contested", { failure: 4, total: 4, success_envs: [] })).toBe("stale_reverify");
    expect(nextStateFromReceipts("retired", { failure: 9, total: 9, success_envs: [] })).toBe("retired");
  });
});
