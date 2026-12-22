import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { auditPathFromLeaves, emptyRoot, leafHash, nodeHash, rootFromLeaves, verifyInclusion } from "@cm/shared";

const mk = (n: number) => Promise.all(Array.from({ length: n }, (_, i) => leafHash(`leaf-${i}`)));
const flip = (h: string) => (h[0] === "0" ? "1" : "0") + h.slice(1);

describe("merkle", () => {
  it("matches RFC 6962 known vectors", async () => {
    expect(await emptyRoot()).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await leafHash("")).toBe("6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d");
  });

  it("every index verifies for every size 1..40", async () => {
    for (let n = 1; n <= 40; n++) {
      const ls = await mk(n);
      const root = await rootFromLeaves(ls);
      for (let i = 0; i < n; i++) {
        const path = await auditPathFromLeaves(i, ls);
        expect(await verifyInclusion(ls[i]!, i, n, path, root)).toBe(true);
      }
    }
  });

  it("property: random n and index verify; tampering fails", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 200 }), fc.nat(), fc.nat(), async (n, a, b) => {
        const ls = await mk(n);
        const i = a % n;
        const root = await rootFromLeaves(ls);
        const path = await auditPathFromLeaves(i, ls);
        expect(await verifyInclusion(ls[i]!, i, n, path, root)).toBe(true);
        expect(await verifyInclusion(flip(ls[i]!), i, n, path, root)).toBe(false);
        expect(await verifyInclusion(ls[i]!, i, n, path, flip(root))).toBe(false);
        if (n > 1) expect(await verifyInclusion(ls[i]!, (i + 1) % n, n, path, root)).toBe(false);
        if (path.length > 0) {
          const j = b % path.length;
          const bad = path.map((p, k) => (k === j ? flip(p) : p));
          expect(await verifyInclusion(ls[i]!, i, n, bad, root)).toBe(false);
          expect(await verifyInclusion(ls[i]!, i, n, path.slice(1), root)).toBe(false);
        }
        expect(await verifyInclusion(ls[i]!, i, n, [...path, await nodeHash(root, root)], root)).toBe(false);
      }),
      { numRuns: 40 },
    );
  });

  it("rejects out-of-range and malformed input without throwing", async () => {
    const ls = await mk(3);
    const root = await rootFromLeaves(ls);
    expect(await verifyInclusion(ls[0]!, 3, 3, [], root)).toBe(false);
    expect(await verifyInclusion(ls[0]!, -1, 3, [], root)).toBe(false);
    expect(await verifyInclusion("zz", 0, 3, ["nothex"], root)).toBe(false);
  });
});
