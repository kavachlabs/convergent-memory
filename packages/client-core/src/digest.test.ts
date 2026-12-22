import type { Digest } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { entryMatchesErrorSig, filterDigest } from "./digest";
import { entry } from "./fixtures";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

const digest = (claims: Digest["claims"]): Digest => ({ room: "web:demo.rooms.local/q", digest_version: 5, generated_at: 1, claims });

describe("filterDigest", () => {
  const e1 = entry({ claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FA1", error_sig: A, section_hash: B, version_range: ">=5.0.0 <6", principals: 3 });
  const e2 = entry({ claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FA2", error_sig: A, section_hash: B, version_range: ">=4.0.0 <5", principals: 9 });
  const e3 = entry({ claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FA3", error_sig: C, section_hash: B, version_range: ">=5.0.0 <6", principals: 5 });
  const d = digest([e1, e2, e3]);

  it("matches exact (error_sig, section_hash, version)", () => {
    expect(filterDigest(d, { error_sig: A, section_hash: B, version: "5.1.0" })).toEqual([e1]);
    expect(filterDigest(d, { error_sig: A, section_hash: B, version: "4.9.9" })).toEqual([e2]);
    expect(filterDigest(d, { error_sig: A, section_hash: B, version: "6.0.0" })).toEqual([]);
  });
  it("does not match a different error_sig or section_hash", () => {
    expect(filterDigest(d, { error_sig: "d".repeat(64), version: "5.1.0" })).toEqual([]);
    expect(filterDigest(d, { error_sig: A, section_hash: "d".repeat(64), version: "5.1.0" })).toEqual([]);
  });
  it("section-only lookups return every live claim in that section, strongest first", () => {
    expect(filterDigest(d, { section_hash: B, version: "5.0.0" }).map((e) => e.claim_id)).toEqual([e3.claim_id, e1.claim_id]);
  });
  it("needs at least one exact key", () => {
    expect(filterDigest(d, { version: "5.0.0" })).toEqual([]);
    expect(filterDigest(d, {})).toEqual([]);
  });
  it("unknown version is excluded unless explicitly allowed", () => {
    expect(filterDigest(d, { error_sig: A })).toEqual([]);
    expect(filterDigest(d, { error_sig: A }, { allowUnknownVersion: true })).toHaveLength(2);
  });
  it("partial versions work", () => {
    expect(filterDigest(d, { error_sig: A, version: "5.1" })).toEqual([e1]);
  });
  it("ignores non-active entries and tolerates a malformed digest", () => {
    const stale = entry({ error_sig: A, state: "retired" as never });
    expect(filterDigest(digest([stale]), { error_sig: A, version: "5.0.0" })).toEqual([]);
    expect(filterDigest({ ...d, claims: undefined as never }, { error_sig: A, version: "5.0.0" })).toEqual([]);
  });
  it("is stable and does not mutate the digest", () => {
    const before = JSON.stringify(d);
    filterDigest(d, { section_hash: B, version: "5.0.0" });
    expect(JSON.stringify(d)).toBe(before);
  });

  it("matches entries by any alias in error_sigs (tsc, Node, Bun wordings for one converged fix)", () => {
    const tscSig = "1".repeat(64);
    const nodeSig = "2".repeat(64);
    const bunSig = "3".repeat(64);
    const unrelatedSig = "9".repeat(64);
    const converged = entry({
      claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FA9",
      error_sig: tscSig,
      error_sigs: [tscSig, nodeSig, bunSig],
      section_hash: B,
      version_range: ">=5.0.0 <6",
      kind: "make_async",
      risk_tier: 2,
      fix: { symbol: "cookies", await_call: true },
    });
    const multiDigest = digest([converged, e3]);

    expect(entryMatchesErrorSig(converged, tscSig)).toBe(true);
    expect(entryMatchesErrorSig(converged, nodeSig)).toBe(true);
    expect(entryMatchesErrorSig(converged, bunSig)).toBe(true);
    expect(entryMatchesErrorSig(converged, unrelatedSig)).toBe(false);

    expect(filterDigest(multiDigest, { error_sig: tscSig, version: "5.1.0" })).toEqual([converged]);
    expect(filterDigest(multiDigest, { error_sig: nodeSig, version: "5.1.0" })).toEqual([converged]);
    expect(filterDigest(multiDigest, { error_sig: bunSig, version: "5.1.0" })).toEqual([converged]);
    expect(filterDigest(multiDigest, { error_sig: unrelatedSig, version: "5.1.0" })).toEqual([]);
  });
});
