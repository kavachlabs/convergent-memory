import { generateKeyPair, parseClaim, parseReceiptInput, verifyClaimSignature, verifyReceiptSignature } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { buildClaim, buildReceipt, buildSignedClaim, buildSignedReceipt, envHash, evidenceFromExitCodes, statusFromExitCode } from "./buildClaim";
import { normalizeError } from "./errorSig";

const base = {
  room: "web:demo.rooms.local/quickstart",
  section_hash: "9f2c".repeat(16),
  version_range: ">=5.0.0 <6",
  error: { status: 400, code: "missing_header", message: "Idempotency-Key", symbol: "POST /v2/charge" },
  kind: "add_header" as const,
  fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" as const },
  evidence: { before_status: 400, after_status: 200 },
};

describe("buildClaim", () => {
  it("assembles a valid claim with normalised error and tier", async () => {
    const r = await buildClaim(base);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.error_norm).toBe("http 400 missing_header idempotency-key post /v2/charge");
    expect(r.value.error_sig).toBe((await normalizeError(base.error)).error_sig);
    expect(r.value.risk_tier).toBe(1);
    expect(r.value.claim_id).toMatch(/^clm_/);
    expect(parseClaim(r.value).ok).toBe(true);
  });
  it("accepts raw text and never embeds it", async () => {
    const raw = "HTTP 400 Bad Request at /Users/jane/app.js:3 alice@acme.com";
    const r = await buildClaim({ ...base, error: raw });
    expect(r.ok).toBe(true);
    if (r.ok) expect(JSON.stringify(r.value)).not.toMatch(/jane|alice|Bad Request/);
  });
  it("accepts a precomputed normalised error", async () => {
    const e = await normalizeError("TypeError: x is not a function");
    const r = await buildClaim({ ...base, error: e });
    expect(r.ok && r.value.error_norm).toBe("typeerror x is not a function");
  });
  it("includes source_ref only for web rooms", async () => {
    expect((await buildClaim({ ...base, source_ref: "/changelog#v5" })).ok).toBe(true);
    const r = await buildClaim({ ...base, room: "pkg:npm/openai", source_ref: "/changelog" });
    expect(!r.ok && r.error.code).toBe("source_ref_not_allowed");
  });
  it("rejects invalid fields via parseClaim", async () => {
    expect((await buildClaim({ ...base, room: "web:Evil.com/x" })).ok).toBe(false);
    expect((await buildClaim({ ...base, version_range: "banana" })).ok).toBe(false);
    expect((await buildClaim({ ...base, fix: { symbol: "POST /v2/charge", header: "bad header", value_kind: "uuid" } })).ok).toBe(false);
    expect((await buildClaim({ ...base, evidence: { before_status: 1, after_status: 200 } })).ok).toBe(false);
  });
  it("accepts remove_param, rename_symbol, and move_import kinds", async () => {
    const r1 = await buildClaim({ ...base, kind: "remove_param", fix: { symbol: "client.messages.create", param: "old_flag" } });
    const r2 = await buildClaim({ ...base, kind: "rename_symbol", fix: { from: "Client.oldMethod", to: "Client.newMethod" } });
    const r3 = await buildClaim({ ...base, kind: "move_import", fix: { name: "Client", from_module: "@acme/a", to_module: "@acme/b" } });
    expect(r1.ok && r1.value.risk_tier).toBe(1);
    expect(r2.ok && r2.value.risk_tier).toBe(1);
    expect(r3.ok && r3.value.risk_tier).toBe(1);
  });
  it("accepts tier-2 make_async, replace_chain, and move_response_field kinds and scans secrets", async () => {
    const rAsync = await buildClaim({ ...base, kind: "make_async", fix: { symbol: "cookies", await_call: true } });
    const rChain = await buildClaim({
      ...base,
      kind: "replace_chain",
      fix: { from_symbol: "z.string.email", to_symbol: "z.email" },
    });
    const rMove = await buildClaim({
      ...base,
      kind: "move_response_field",
      fix: { symbol: "client.responses.create", from_path: "choices.0.message.content", to_path: "output_text" },
    });
    expect(rAsync.ok && rAsync.value.risk_tier).toBe(2);
    expect(rChain.ok && rChain.value.risk_tier).toBe(2);
    expect(rMove.ok && rMove.value.risk_tier).toBe(2);

    const secretMove = await buildClaim({
      ...base,
      kind: "move_response_field",
      fix: { symbol: "client.responses.create", from_path: "AKIAIOSFODNN7EXAMPLE", to_path: "output_text" },
    });
    expect(secretMove.ok).toBe(false);
  });
  it("rejects tier-3 and unknown kinds", async () => {
    const t3 = await buildClaim({ ...base, kind: "exec_step" as never, fix: { cmd: "x" } as never });
    expect(!t3.ok && t3.error.code).toBe("tier3_rejected");
    const unk = await buildClaim({ ...base, kind: "nope" as never });
    expect(unk.ok).toBe(false);
  });
  it("rejects claims whose fields look like credentials", async () => {
    const r = await buildClaim({
      ...base,
      kind: "change_default",
      fix: { symbol: "client.auth", option: "token", value: "sk-abcdefghijklmnopqrstuvwxyz0123" },
    });
    expect(r.ok).toBe(false);
  });
});

describe("signing", () => {
  it("buildSignedClaim signs with the agent key (real @cm/shared sign module)", async () => {
    const kp = await generateKeyPair();
    const r = await buildSignedClaim(base, kp.privateKey);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(await verifyClaimSignature(r.value.claim, r.value.sig, kp.publicKey)).toBe(true);
    const other = await generateKeyPair();
    expect(await verifyClaimSignature(r.value.claim, r.value.sig, other.publicKey)).toBe(false);
  });
  it("does not sign invalid claims", async () => {
    const kp = await generateKeyPair();
    expect((await buildSignedClaim({ ...base, version_range: "nope" }, kp.privateKey)).ok).toBe(false);
  });
  it("builds and signs receipts", async () => {
    const kp = await generateKeyPair();
    const env = { runtime: "node22", os: "Darwin", harness: "claude-code" };
    const r = await buildSignedReceipt({ claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV", resolved: true, version: "5.1.0", env }, kp.privateKey);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(parseReceiptInput(r.value.receipt).ok).toBe(true);
    expect(await verifyReceiptSignature(r.value.receipt, r.value.sig, kp.publicKey)).toBe(true);
    expect(r.value.receipt.env_hash).toBe(await envHash({ ...env, os: "darwin" }));
    expect((await buildReceipt({ claim_id: "bad", resolved: true, version: "5.1.0", env })).ok).toBe(false);
    expect((await buildReceipt({ claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV", resolved: true, version: "latest", env })).ok).toBe(false);
  });
});

describe("exit code mapping", () => {
  it("maps exit codes to statuses", () => {
    expect(statusFromExitCode(0)).toBe(200);
    expect(statusFromExitCode(2)).toBe(400);
    expect(statusFromExitCode(127)).toBe(404);
    expect(statusFromExitCode(1)).toBe(500);
    expect(statusFromExitCode(137)).toBe(500);
    expect(evidenceFromExitCodes(2, 0)).toEqual({ before_status: 400, after_status: 200, before_exit_code: 2, after_exit_code: 0 });
  });
});
