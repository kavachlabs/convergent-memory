import { ERROR_NORM_RE, parseClaim } from "@cm/shared";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normalizeError, normalizeErrorNorm } from "./errorSig";

const n = (s: string) => normalizeErrorNorm(s);

describe("error_norm basics", () => {
  it("matches the spec example", () => {
    expect(normalizeErrorNorm({ status: 400, code: "missing_header", message: "Idempotency-Key", symbol: "POST /v2/charge" })).toBe(
      "http 400 missing_header idempotency-key post /v2/charge",
    );
  });
  it("lower-cases and collapses whitespace", () => {
    expect(n("  TypeError:   Foo   BAR \n")).toBe("typeerror foo bar");
  });
  it("is stable for empty input", () => {
    expect(n("")).toBe("unknown_error");
    expect(n("   ")).toBe("unknown_error");
  });
  it("hashes error_norm", async () => {
    const r = await normalizeError("ValueError: bad thing");
    expect(r.error_norm).toBe("valueerror bad thing");
    expect(r.error_sig).toMatch(/^[0-9a-f]{64}$/);
    expect((await normalizeError("ValueError: bad thing")).error_sig).toBe(r.error_sig);
  });
  it("caps length at 256 on a token boundary", () => {
    const long = Array.from({ length: 200 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}`).join(" ");
    const out = n(long);
    expect(out.length).toBeLessThanOrEqual(256);
    expect(out.endsWith(" ")).toBe(false);
  });
});

interface Fixture {
  name: string;
  a: string;
  b: string;
  expectIncludes?: string[];
  expectExcludes?: string[];
}

const same: Fixture[] = [
  {
    name: "node ENOENT with different users and paths",
    a: "Error: ENOENT: no such file or directory, open '/Users/alice/projects/shop/config/settings.json'\n    at Object.openSync (node:fs:601:3)\n    at /Users/alice/projects/shop/node_modules/x/index.js:12:5",
    b: "Error: ENOENT: no such file or directory, open '/home/ci-runner-77/work/app/config/settings.json'\n    at Object.openSync (node:fs:603:3)\n    at /home/ci-runner-77/work/app/node_modules/x/index.js:99:1",
    expectIncludes: ["error", "enoent"],
    expectExcludes: ["alice", "ci-runner", "/users", "/home"],
  },
  {
    name: "node ECONNREFUSED with different hosts, ports and timestamps",
    a: "2025-01-03T10:22:31.123Z Error: connect ECONNREFUSED 10.0.4.12:5432\n    at TCPConnectWrap.afterConnect (node:net:1555:16)",
    b: "2025-06-11T01:02:03.999Z Error: connect ECONNREFUSED 192.168.1.77:6543\n    at TCPConnectWrap.afterConnect (node:net:1600:2)",
    expectIncludes: ["econnrefused"],
    expectExcludes: ["10.0", "5432", "2025"],
  },
  {
    name: "getaddrinfo ENOTFOUND hostnames",
    a: "Error: getaddrinfo ENOTFOUND db-prod-3.acme-internal.com",
    b: "Error: getaddrinfo ENOTFOUND api.staging.example.io",
    expectIncludes: ["getaddrinfo", "enotfound"],
  },
  {
    name: "python traceback with different paths, lines and users",
    a: 'Traceback (most recent call last):\n  File "/home/bob/app/main.py", line 42, in <module>\n    client.messages.create(max_tokens=5)\n  File "/home/bob/.venv/lib/python3.12/site-packages/anthropic/_base.py", line 910, in create\n    raise TypeError(msg)\nTypeError: create() got an unexpected keyword argument \'max_tokens_to_sample\'',
    b: 'Traceback (most recent call last):\n  File "C:\\Users\\Carol\\code\\proj\\run.py", line 7, in <module>\n    client.messages.create(max_tokens=5)\n  File "C:\\Users\\Carol\\AppData\\site-packages\\anthropic\\_base.py", line 1002, in create\n    raise TypeError(msg)\nTypeError: create() got an unexpected keyword argument \'max_tokens_to_sample\'',
    expectIncludes: ["typeerror", "max_tokens_to_sample"],
    expectExcludes: ["bob", "carol", "main.py"],
  },
  {
    name: "python ModuleNotFoundError",
    a: "ModuleNotFoundError: No module named 'anthropic.types.beta'",
    b: 'Traceback (most recent call last):\n  File "/tmp/x.py", line 1, in <module>\n    import anthropic.types.beta\nModuleNotFoundError: No module named \'anthropic.types.beta\'',
    expectIncludes: ["modulenotfounderror", "anthropic.types.beta"],
  },
  {
    name: "http 400 json error with request ids and timestamps",
    a: 'HTTP 400 Bad Request POST https://api.acme.dev/v2/charge?foo=bar {"error":{"type":"invalid_request_error","code":"missing_header","message":"Missing header idempotency-key"},"request_id":"req_9f8a7b6c5d4e3f2a1b0c"} 2025-03-04T11:00:00Z',
    b: 'HTTP 400 Bad Request POST https://sandbox.acme.dev/v2/charge?a=1&b=2 {"error":{"type":"invalid_request_error","code":"missing_header","message":"Missing header idempotency-key"},"request_id":"req_0a1b2c3d4e5f6a7b8c9d"} 2026-12-24T23:59:59Z',
    expectIncludes: ["400", "missing_header", "/v2/charge"],
    expectExcludes: ["acme.dev", "req_9f8a", "2025"],
  },
  {
    name: "axios status code with ids in path",
    a: "AxiosError: Request failed with status code 404 on GET /v1/customers/cus_Nf83jd9aKd02mx/subscriptions",
    b: "AxiosError: Request failed with status code 404 on GET /v1/customers/cus_Zz11qq22ww33ee/subscriptions",
    expectIncludes: ["404", "/v1/customers/{id}/subscriptions"],
  },
  {
    name: "uuid and ulid ids",
    a: "Error: resource 3f2504e0-4f89-11d3-9a0c-0305e82c3301 not found (trace 01ARZ3NDEKTSV4RRFFQ69G5FAV)",
    b: "Error: resource 9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d not found (trace 01BX5ZZKBKACTAV9WEVGEMMVRZ)",
    expectIncludes: ["resource", "not found"],
    expectExcludes: ["3f2504e0", "01arz3"],
  },
  {
    name: "CLI error with tokens and emails",
    a: `Error: Invalid access token for alice@acme.com: ${["sbp", "0123456789abcdef0123456789abcdef01234567"].join("_")}. Run supabase login again.`,
    b: `Error: Invalid access token for zed@other.org: ${["sbp", "fedcba9876543210fedcba9876543210fedcba98"].join("_")}. Run supabase login again.`,
    expectIncludes: ["supabase login"],
    expectExcludes: ["alice", "sbp_", "zed"],
  },
  {
    name: "supabase cli flag removed",
    a: "unknown flag: --project-ref\nTry rerunning the command with --debug to troubleshoot the error. (pid 12345)",
    b: "unknown flag: --project-ref\nTry rerunning the command with --debug to troubleshoot the error. (pid 99881)",
    expectIncludes: ["--project-ref"],
  },
  {
    name: "postgres auth failure with user and host",
    a: 'password authentication failed for user "alice" at host 10.1.2.3 port 5432',
    b: 'password authentication failed for user "bob_the_builder" at host db.corp.internal port 6000',
    expectExcludes: ["alice", "bob"],
  },
  {
    name: "typescript compile error with different files and positions",
    a: "src/api/client.ts(45,12): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
    b: "packages/web/lib/api/client.ts(7,1): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
    expectIncludes: ["ts2345"],
  },
  {
    name: "rust compile error",
    a: "error[E0308]: mismatched types\n --> src/main.rs:5:18\n  |\n5 |     let x: u32 = \"a\";",
    b: "error[E0308]: mismatched types\n --> crates/foo/src/lib.rs:120:3",
    expectIncludes: ["e0308", "mismatched types"],
  },
  {
    name: "npm package versions are dropped",
    a: "Cannot find module '@acme/sdk' (required by lodash@4.17.21) with node v20.11.1",
    b: "Cannot find module '@acme/sdk' (required by lodash@4.17.20) with node v22.3.0",
    expectIncludes: ["@acme/sdk"],
  },
  {
    name: "timeouts with durations",
    a: "TimeoutError: request timed out after 30000ms (attempt 3 of 5)",
    b: "TimeoutError: request timed out after 15000ms (attempt 1 of 5)",
  },
  {
    name: "bearer tokens and jwt",
    a: "401 Unauthorized: invalid token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEFghiJKLmnoPQRstuVWX Authorization: Bearer abcdef0123456789abcdef",
    b: "401 Unauthorized: invalid token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhYmNkZWYifQ.zzzYYYxxxWWWvvvUUUtttSSS Authorization: Bearer 99887766554433221100ff",
    expectIncludes: ["401", "unauthorized"],
    expectExcludes: ["eyj", "bearer abc"],
  },
];

describe("convergence: same failure, different machines", () => {
  for (const f of same) {
    it(f.name, async () => {
      const a = await normalizeError(f.a);
      const b = await normalizeError(f.b);
      expect(a.error_norm).toBe(b.error_norm);
      expect(a.error_sig).toBe(b.error_sig);
      expect(a.error_norm).toMatch(ERROR_NORM_RE);
      expect(a.error_norm).not.toBe("unknown_error");
      for (const inc of f.expectIncludes ?? []) expect(a.error_norm).toContain(inc);
      for (const exc of f.expectExcludes ?? []) expect(a.error_norm).not.toContain(exc);
    });
  }
});

describe("divergence: different failures", () => {
  const distinct = [
    "HTTP 400 missing_header idempotency-key POST /v2/charge",
    "HTTP 401 missing_header idempotency-key POST /v2/charge",
    "HTTP 400 missing_header idempotency-key POST /v2/refund",
    "HTTP 400 invalid_param amount POST /v2/charge",
    "TypeError: create() got an unexpected keyword argument 'max_tokens_to_sample'",
    "TypeError: create() got an unexpected keyword argument 'stop_sequences'",
    "ModuleNotFoundError: No module named 'anthropic.types.beta'",
    "ModuleNotFoundError: No module named 'anthropic.types.legacy'",
    "unknown flag: --project-ref",
    "unknown flag: --db-url",
    "Error: ENOENT: no such file or directory",
    "Error: ECONNREFUSED",
    "error TS2345: Argument of type 'string'",
    "error TS2322: Argument of type 'string'",
  ];
  it("produces unique signatures", async () => {
    const sigs = new Set((await Promise.all(distinct.map((d) => normalizeError(d)))).map((r) => r.error_sig));
    expect(sigs.size).toBe(distinct.length);
  });
});

describe("structured input", () => {
  it("converges with the equivalent text form", () => {
    const structured = normalizeErrorNorm({ status: 400, code: "missing_header", message: "idempotency-key", symbol: "POST /v2/charge" });
    expect(structured).toBe(n("http 400 missing_header idempotency-key POST /v2/charge"));
  });
  it("does not duplicate status or code already in the message", () => {
    expect(normalizeErrorNorm({ status: 404, code: "ENOENT", message: "ENOENT: not found" })).toBe("http 404 enoent not found");
    expect(normalizeErrorNorm({ status: 404, message: "Request failed with status code 404" })).toBe("request failed with status code 404");
  });
  it("uses the stack head when there is no message and drops frames", () => {
    const stack = "ReferenceError: fetchUser is not defined\n    at handler (/srv/app/handler.js:10:5)\n    at process (node:internal/process:1:1)";
    expect(normalizeErrorNorm({ stack })).toBe("referenceerror fetchuser is not defined");
  });
  it("sanitises symbol paths and ignores out-of-range statuses", () => {
    expect(normalizeErrorNorm({ status: 999, code: "x_err", symbol: "GET /users/8f14e45fceea167a5a36dedd4bea2543/posts" })).toBe(
      "x_err get /users/{id}/posts",
    );
  });
});

describe("claim compatibility", () => {
  it("output is accepted as error_norm by parseClaim's format checks", async () => {
    const { error_norm, error_sig } = await normalizeError('AxiosError: Request failed with status code 400 `weird` \\ chars "Q" ÄÖ');
    const r = parseClaim({
      claim_id: "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      room: "web:demo.rooms.local/quickstart",
      section_hash: "a".repeat(64),
      version_range: ">=5.0.0 <6",
      error_sig,
      error_norm,
      kind: "add_header",
      fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
      evidence: { before_status: 400, after_status: 200 },
      risk_tier: 1,
    });
    expect(r.ok).toBe(true);
  });
});

describe("properties", () => {
  const word = fc.stringMatching(/^[a-z]{3,10}$/);
  it("path / user / host / id noise never changes the norm", () => {
    fc.assert(
      fc.property(
        word,
        word,
        fc.stringMatching(/^[a-z][a-z0-9]{4,10}$/),
        fc.stringMatching(/^[0-9a-f]{32}$/),
        fc.integer({ min: 1, max: 99999 }),
        (a, b, user, hex, line) => {
          const base = "TypeError: cannot read properties of undefined (reading 'foo')";
          const noisy = (u: string, h: string, l: number, host: string) =>
            `${base}\n    at fn (/home/${u}/${a}/${b}.js:${l}:7)\nrequest_id=${h} host ${host}.example.com`;
          expect(n(noisy(user, hex, line, a))).toBe(n(noisy("zzzuser", "f".repeat(32), 1, b)));
        },
      ),
      { numRuns: 100 },
    );
  });
  it("always yields a valid error_norm", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (s) => {
        const out = normalizeErrorNorm(s);
        expect(out).toMatch(ERROR_NORM_RE);
        expect(out.length).toBeLessThanOrEqual(256);
        expect(/[A-Z`\\]/.test(out)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
});

describe("M11: tenant ids and inline locations", () => {
  it("strips Stripe-style ids", () => {
    expect(n("No such customer: 'cus_NffrFeUfNV2Hib'")).toBe("no such customer");
    expect(n("pi_3MtwBwLkdIwHu7ix28a3tqPa declined")).toBe("declined");
  });
  it("strips the value after tenant keywords but keeps the keyword and the rest", () => {
    expect(n("Error for org acme-corp-billing failed")).toBe("error for org failed");
    expect(n("patient JohnDoe not found")).toBe("patient not found");
    expect(n("customer not found")).toBe("customer not found");
    expect(n("Forbidden for tenant: Globex Inc")).not.toContain("globex");
  });
  it("strips inline frames and node: locations in single-line errors", () => {
    expect(n("Error: x (/srv/a/b.js:12:5) boom")).toBe("error x boom");
    expect(n("Error: open failed (node:fs:601:3)")).toBe("error open failed");
    expect(n("Error: open failed node:fs:601:3")).toBe(n("Error: open failed node:fs:999:7"));
  });
  it("keeps error codes intact", () => {
    expect(n("ERR_HTTP2_INVALID_STREAM invalid_request_error")).toBe("err_http2_invalid_stream invalid_request_error");
  });
});
