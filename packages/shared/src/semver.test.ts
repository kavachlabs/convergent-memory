import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compareVersions,
  formatVersion,
  isValidRange,
  normalizeRange,
  parseRange,
  parseVersion,
  rangesOverlap,
  satisfies,
} from "./semver";

describe("parseVersion / compare", () => {
  it("parses full versions", () => {
    expect(parseVersion("5.1.2")).toEqual({ major: 5, minor: 1, patch: 2, prerelease: [] });
    expect(parseVersion("v1.0.0-rc.1+build.5")).toEqual({ major: 1, minor: 0, patch: 0, prerelease: ["rc", 1] });
    expect(parseVersion("5.1")).toBeNull();
    expect(parseVersion("01.0.0")).toBeNull();
    expect(parseVersion("x")).toBeNull();
  });
  it("orders prereleases below releases", () => {
    const v = (s: string) => parseVersion(s)!;
    expect(compareVersions(v("1.0.0-alpha"), v("1.0.0"))).toBe(-1);
    expect(compareVersions(v("1.0.0-alpha"), v("1.0.0-alpha.1"))).toBe(-1);
    expect(compareVersions(v("1.0.0-alpha.1"), v("1.0.0-alpha.beta"))).toBe(-1);
    expect(compareVersions(v("1.0.0-beta.2"), v("1.0.0-beta.11"))).toBe(-1);
    expect(compareVersions(v("2.0.0"), v("10.0.0"))).toBe(-1);
    expect(compareVersions(v("1.2.3"), v("1.2.3"))).toBe(0);
  });
});

describe("satisfies", () => {
  const cases: [string, string, boolean][] = [
    ["5.0.0", ">=5.0.0 <6", true],
    ["5.9.9", ">=5.0.0 <6", true],
    ["6.0.0", ">=5.0.0 <6", false],
    ["4.9.9", ">=5.0.0 <6", false],
    ["5.1.0", "^5.1", true],
    ["5.0.9", "^5.1", false],
    ["6.0.0", "^5.1", false],
    ["0.2.5", "^0.2.3", true],
    ["0.3.0", "^0.2.3", false],
    ["0.0.3", "^0.0.3", true],
    ["0.0.4", "^0.0.3", false],
    ["5.7.1", "5.x", true],
    ["6.0.0", "5.x", false],
    ["5.1.9", "5.1.x", true],
    ["5.2.0", "5.1.x", false],
    ["5.1.9", "~5.1.2", true],
    ["5.2.0", "~5.1.2", false],
    ["5.9.0", "~5", true],
    ["1.2.3", "*", true],
    ["1.2.3", "", true],
    ["1.2.3", "1.2.3", true],
    ["1.2.4", "=1.2.3", false],
    ["6.0.0", ">5", true],
    ["5.9.9", ">5", false],
    ["5.2.0", ">5.1", true],
    ["5.1.9", "<=5.1", true],
    ["5.2.0", "<=5.1", false],
    ["2.9.0", "1.2 - 2", true],
    ["3.0.0", "1.2 - 2", false],
    ["1.1.9", "1.2 - 2", false],
    ["2.3.4", "1.2.3 - 2.3.4", true],
    ["2.3.5", "1.2.3 - 2.3.4", false],
    ["1.0.0", "^1 || ^3", true],
    ["2.0.0", "^1 || ^3", false],
    ["3.1.0", "^1 || ^3", true],
    ["5.0.0", ">= 5.0.0 < 6", true],
    // prerelease rule
    ["6.0.0-beta.1", "5.x", false],
    ["5.0.0-rc.1", ">=5.0.0-rc.0 <6", true],
    ["5.1.0-rc.1", ">=5.0.0-rc.0 <6", false],
    // partial observed versions are coerced
    ["20.19", ">=20.19.0", true],
    ["20", ">=20.19.0", false],
  ];
  it.each(cases)("%s in %s -> %s", (v, r, expected) => {
    expect(satisfies(v, r)).toBe(expected);
  });
  it("returns false on garbage", () => {
    expect(satisfies("abc", "^1")).toBe(false);
    expect(satisfies("1.0.0", ">>1")).toBe(false);
  });
});

describe("parseRange", () => {
  it("rejects unsupported or oversized input", () => {
    for (const r of [">>1", "1.2.3.4", "^", "latest", "1 ||", "a - b", "x".repeat(65), "1.0.0 <"]) {
      expect(isValidRange(r), r).toBe(false);
    }
  });
  it("accepts the spec examples", () => {
    for (const r of [">=5.0.0 <6", "^5.1", "5.x", "~1.2", "*", "1.x || 2.x", "<=3.0.0"]) {
      expect(parseRange(r), r).not.toBeNull();
    }
  });
});

describe("rangesOverlap", () => {
  const cases: [string, string, boolean][] = [
    [">=5.0.0 <6", "^5.1", true],
    [">=5.0.0 <6", "^6", false],
    ["5.x", "<5.0.0", false],
    ["5.x", "<=5.0.0", true],
    ["<5", ">=5", false],
    ["<=5.0.0", ">=5.0.0", true],
    ["^1 || ^3", "3.2.x", true],
    ["^1 || ^3", "2.x", false],
    ["*", "1.2.3", true],
    ["1.2.3", "1.2.4", false],
  ];
  it.each(cases)("%s ~ %s -> %s", (a, b, expected) => {
    expect(rangesOverlap(a, b)).toBe(expected);
    expect(rangesOverlap(b, a)).toBe(expected);
  });
  it("is false on parse failure", () => {
    expect(rangesOverlap("garbage", "*")).toBe(false);
  });
});

describe("normalizeRange", () => {
  it("desugars to explicit bounds", () => {
    expect(normalizeRange("^5.1")).toBe(">=5.1.0 <6.0.0");
    expect(normalizeRange("5.x")).toBe(">=5.0.0 <6.0.0");
    expect(normalizeRange(">=5.0.0 <6")).toBe(">=5.0.0 <6.0.0");
    expect(normalizeRange("*")).toBe("*");
    expect(normalizeRange("1.2.3")).toBe("1.2.3");
    expect(normalizeRange("^1 || ~2.1")).toBe(">=1.0.0 <2.0.0 || >=2.1.0 <2.2.0");
    expect(normalizeRange("bad")).toBeNull();
  });
});

describe("properties", () => {
  const ver = fc
    .tuple(fc.nat({ max: 20 }), fc.nat({ max: 20 }), fc.nat({ max: 20 }))
    .map(([a, b, c]) => `${a}.${b}.${c}`);
  const range = fc.oneof(
    ver.map((v) => `^${v}`),
    ver.map((v) => `~${v}`),
    ver.map((v) => `>=${v}`),
    ver.map((v) => `<${v}`),
    fc.nat({ max: 20 }).map((m) => `${m}.x`),
    fc.tuple(ver, ver).map(([a, b]) => `>=${a} <${b}`),
  );
  it("a version in both ranges implies overlap", () => {
    fc.assert(
      fc.property(ver, range, range, (v, a, b) => {
        if (satisfies(v, a) && satisfies(v, b)) expect(rangesOverlap(a, b)).toBe(true);
      }),
    );
  });
  it("overlap is symmetric and normalisation preserves membership", () => {
    fc.assert(
      fc.property(ver, range, range, (v, a, b) => {
        expect(rangesOverlap(a, b)).toBe(rangesOverlap(b, a));
        expect(satisfies(v, normalizeRange(a)!)).toBe(satisfies(v, a));
      }),
    );
  });
  it("formatVersion round-trips", () => {
    fc.assert(fc.property(ver, (v) => { expect(formatVersion(parseVersion(v)!)).toBe(v); }));
  });
});
