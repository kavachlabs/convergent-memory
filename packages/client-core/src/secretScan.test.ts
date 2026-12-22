import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assertNoSecrets, checkNoSecrets, containsSecret, scanForSecrets, scanString, SecretDetectedError } from "./secretScan";

const kinds = (s: string) => scanString(s).map((f) => f.kind);

describe("secret scanner detects", () => {
  const cases: [string, string, string][] = [
    ["aws access key", "found AKIAIOSFODNN7EXAMPLE in log", "aws_access_key"],
    ["aws secret", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "aws_secret"],
    ["github token", "ghp_16C7e42F292c6912E7710c838347Ae178B4a", "github_token"],
    ["github fine grained", "github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG", "github_token"],
    ["jwt", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "jwt"],
    ["private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIE", "private_key"],
    ["openssh private key", "-----BEGIN OPENSSH PRIVATE KEY-----", "private_key"],
    ["sk key", "sk-proj-abcdefghijklmnopqrstuvwxyz012345", "sk_api_key"],
    ["anthropic key", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", "sk_api_key"],
    ["stripe key", ["sk", "live", "51HxyzABCDEFGHIJKLMNOPQRST"].join("_"), "stripe_key"],
    ["slack", "xoxb-123456789012-abcdefghijkl", "slack_token"],
    ["google", "AIzaSyA1234567890abcdefghijklmnopqrstuv", "google_api_key"],
    ["bearer", "Authorization: Bearer abcdef0123456789abcdef", "bearer"],
    ["basic auth url", "postgres://admin:hunter2pass@db.internal/app", "basic_auth_url"],
    ["password assignment", "password=Sup3rS3cret!", "credential_assignment"],
    ["api key assignment", '{"api_key": "abcd1234efgh"}', "credential_assignment"],
    ["long hex", "secret deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", "long_hex"],
    ["high entropy", "token x9Fq2LmZp7Rt3VwKb8NcYd5HsJu1GaEo", "high_entropy"],
  ];
  for (const [name, text, kind] of cases) {
    it(name, () => {
      expect(kinds(text)).toContain(kind);
      expect(containsSecret({ nested: [text] })).toBe(true);
    });
  }
});

describe("secret scanner allows", () => {
  it("hashes, claim ids and identifiers", () => {
    const claim = {
      claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      room: "web:demo.rooms.local/quickstart",
      section_hash: "9f2c".repeat(16),
      error_sig: "3b7a".repeat(16),
      error_norm: "http 400 missing_header idempotency-key post /v2/charge",
      fix: { symbol: "POST /v2/charge", header: "x-idempotency-key", value_kind: "uuid" },
    };
    expect(scanForSecrets(claim)).toEqual([]);
    expect(kinds("ChatCompletionStreamResponseFormatOptions and ERR_HTTP2_INVALID_STREAM_STATE_ERROR")).toEqual([]);
    expect(kinds("client.messages.create_with_streaming_response_helper")).toEqual([]);
  });
  it("throws without echoing the payload", () => {
    try {
      assertNoSecrets({ a: "ghp_16C7e42F292c6912E7710c838347Ae178B4a" });
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(SecretDetectedError);
      expect((e as Error).message).not.toContain("16C7e42F");
    }
    const r = checkNoSecrets({ a: "sk-abcdefghijklmnopqrstuvwxyz" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).not.toContain("abcdefghijkl");
    expect(checkNoSecrets({ a: "fine" })).toEqual({ ok: true, value: true });
  });
  it("scans keys too", () => {
    expect(containsSecret({ ["ghp_16C7e42F292c6912E7710c838347Ae178B4a"]: 1 })).toBe(true);
  });
  it("random plain words are not flagged", () => {
    fc.assert(
      fc.property(fc.array(fc.stringMatching(/^[a-z]{2,10}$/), { maxLength: 30 }), (ws) => {
        expect(containsSecret(ws.join(" "))).toBe(false);
      }),
      { numRuns: 200 },
    );
  });
});
