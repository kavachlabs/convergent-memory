import { describe, expect, it } from "vitest";
import { clusterKey } from "./canonical";
import { reconnectDelay, RECONNECT_MAX_MS, RECONNECT_MIN_MS } from "./constants";
import {
  deriveOpId,
  fixClusterKey,
  fromBase64Url,
  fromHex,
  HEX64_RE,
  isClaimId,
  isOpId,
  newClaimId,
  opId,
  sha256Hex,
  toBase64Url,
  toHex,
  ulid,
  ulidTime,
} from "./ids";

describe("ids", () => {
  it("ulid is 26 Crockford chars and encodes time", () => {
    const t = 1_765_000_000_000;
    const u = ulid(t, () => new Uint8Array(10));
    expect(u).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(u.slice(10)).toBe("0".repeat(16));
    expect(ulidTime(u)).toBe(t);
    expect(ulid(0, () => new Uint8Array(10).fill(255)).slice(10)).toBe("Z".repeat(16));
  });
  it("ulids sort by time", () => {
    expect(ulid(1000) < ulid(2000)).toBe(true);
  });
  it("claim ids and op ids", () => {
    const c = newClaimId();
    expect(isClaimId(c)).toBe(true);
    expect(isClaimId("clm_123")).toBe(false);
    expect(ulidTime(c)).toBeGreaterThan(0);
    const o = opId();
    expect(isOpId(o)).toBe(true);
    expect(new Set(Array.from({ length: 1000 }, () => opId())).size).toBe(1000);
  });
  it("deriveOpId is deterministic and part-separated", async () => {
    const a = await deriveOpId("promote", "web:x/", "cls_1");
    expect(a).toBe(await deriveOpId("promote", "web:x/", "cls_1"));
    expect(a).not.toBe(await deriveOpId("promote", "web:x/c", "ls_1"));
    expect(isOpId(a)).toBe(true);
  });
  it("sha256Hex matches known vector", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("hex and base64url round-trip", () => {
    const b = new Uint8Array([0, 1, 250, 255, 62, 63]);
    expect(fromHex(toHex(b))).toEqual(b);
    expect(fromBase64Url(toBase64Url(b))).toEqual(b);
    expect(toBase64Url(new Uint8Array(32))).toHaveLength(43);
    expect(toBase64Url(new Uint8Array(64))).toHaveLength(86);
    expect(() => fromHex("zz")).toThrow();
    expect(() => fromBase64Url("a+b")).toThrow();
  });

  it("fixClusterKey converges across different error_sigs for the same canonical fix while clusterKey stays backward-compatible", async () => {
    const tscSig = "1".repeat(64);
    const nodeSig = "2".repeat(64);
    const bunSig = "3".repeat(64);
    const fixA = { symbol: "post /v2/charge/", header: "X-Idempotency-Key", value_kind: "uuid" as const };
    const fixB = { header: "x-idempotency-key", symbol: "POST /v2/charge", value_kind: "uuid" as const };

    const fk1 = await fixClusterKey("add_header", fixA);
    const fk2 = await fixClusterKey("add_header", fixB);
    expect(fk1).toMatch(HEX64_RE);
    expect(fk1).toBe(fk2);

    // Legacy clusterKey remains distinct per error_sig for backward compatibility.
    expect(clusterKey({ error_sig: tscSig, kind: "add_header", fix: fixA })).not.toBe(
      clusterKey({ error_sig: nodeSig, kind: "add_header", fix: fixB }),
    );
    expect(clusterKey({ error_sig: nodeSig, kind: "add_header", fix: fixA })).not.toBe(
      clusterKey({ error_sig: bunSig, kind: "add_header", fix: fixB }),
    );

    // New Tier-2 AST kinds produce distinct domain-separated fixClusterKeys.
    const asyncKey = await fixClusterKey("make_async", { symbol: "cookies", await_call: true });
    const chainKey = await fixClusterKey("replace_chain", { from_symbol: "z.string.email", to_symbol: "z.email" });
    const moveFieldKey = await fixClusterKey("move_response_field", {
      symbol: "client.responses.create",
      from_path: "choices.0.message.content",
      to_path: "output_text",
    });
    expect(new Set([fk1, asyncKey, chainKey, moveFieldKey]).size).toBe(4);
    await expect(fixClusterKey("exec_step" as never, {})).rejects.toThrow(TypeError);
  });
});

describe("reconnectDelay", () => {
  it("stays within bounds and grows", () => {
    for (let a = 0; a < 40; a++) {
      for (const r of [0, 0.5, 0.999]) {
        const d = reconnectDelay(a, () => r);
        expect(d).toBeGreaterThanOrEqual(RECONNECT_MIN_MS);
        expect(d).toBeLessThanOrEqual(RECONNECT_MAX_MS);
      }
    }
    expect(reconnectDelay(0, () => 1)).toBe(1000);
    expect(reconnectDelay(10, () => 1)).toBe(30_000);
    expect(reconnectDelay(10, () => 0)).toBe(15_000);
  });
});
