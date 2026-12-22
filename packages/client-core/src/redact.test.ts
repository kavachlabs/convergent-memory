import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { redactDeep, redactText } from "./redact";
import { containsSecret, scanForSecrets } from "./secretScan";

const TRACES = [
  `Error: ENOENT: no such file or directory, open '/Users/jane.doe/projects/shop/.env'
    at Object.openSync (node:fs:601:3)
    at readFileSync (/Users/jane.doe/projects/shop/node_modules/dotenv/lib/main.js:88:12)`,
  `Traceback (most recent call last):
  File "C:\\Users\\JDoe\\src\\app\\main.py", line 42, in <module>
    conn = psycopg2.connect(host="db-prod-3.acme-internal.com", user="jdoe_admin")
psycopg2.OperationalError: connection to server at "db-prod-3.acme-internal.com" (10.4.22.7), port 5432 failed: password authentication failed for user "jdoe_admin"`,
  `HTTP 401 POST https://api.acme.dev/v2/charge?api_key=abcdef123456 Authorization: Bearer abcdef0123456789abcdef0123456789 from jane.doe@acme.com on host ip-10-0-3-17.ec2.internal`,
  `fatal: unable to access 'https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/acme/private.git/': Could not resolve host: github.com`,
  `Error: connect ECONNREFUSED 127.0.0.1:5432 at /home/runner/work/app/app/src/db.ts:12:5 (user=ci-bot)`,
  `at Object.<anonymous> (/Users/koustav/code/convergent-memory/packages/x/src/a.ts:3:9) phone +1 415 555 0132 account 4111111111111111`,
];

describe("redactText on realistic traces", () => {
  it("removes paths, hosts, users, emails, tokens", () => {
    const out = TRACES.map((t) => redactText(t));
    const all = out.join("\n");
    for (const bad of [
      "/Users/jane.doe",
      "jane.doe",
      "JDoe",
      "jdoe_admin",
      "acme-internal.com",
      "10.4.22.7",
      "api.acme.dev",
      "abcdef123456",
      "abcdef0123456789",
      "ip-10-0-3-17",
      "ghp_abcdef",
      "127.0.0.1",
      "/home/runner",
      "ci-bot",
      "/Users/koustav",
      "4111111111111111",
      "415 555 0132",
      "acme.com",
    ])
      expect(all, bad).not.toContain(bad);
    expect(out[2]).toContain("<email>");
    expect(out[2]).toContain("<url>");
  });
  it("keeps the shape of the error", () => {
    const out = redactText("TypeError: Cannot read properties of undefined (reading 'foo') at /Users/x/a.js:1:2");
    expect(out).toContain("TypeError: Cannot read properties of undefined (reading 'foo')");
    expect(out).toContain("<path>");
  });
  it("redacts known identities", () => {
    expect(redactText("hello Koustav on mbp-koustav", { usernames: ["koustav"], hostnames: ["mbp-koustav"] })).toBe("hello <user> on <host>");
  });
  it("redacts private key blocks entirely", () => {
    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nQQQQ\n-----END OPENSSH PRIVATE KEY-----";
    expect(redactText(`key:\n${pem}\nend`)).toBe("key:\n<token>\nend");
  });
  it("leaves clean prose alone", () => {
    const s = "Request failed: missing header idempotency-key for POST charge";
    expect(redactText(s)).toBe(s);
  });
  it("redactDeep redacts nested strings and keeps structure", () => {
    const r = redactDeep({ a: ["/Users/z/x.js", { b: "mail a@b.co" }], n: 5, ok: true });
    expect(r).toEqual({ a: ["<path>", { b: "mail <email>" }], n: 5, ok: true });
  });
});

describe("redaction fuzz", () => {
  const ident = fc.stringMatching(/^[a-z][a-z0-9]{5,10}$/).map((s) => "q" + s);
  const filler = fc.array(fc.constantFrom("error", "failed", "at", "while", "reading", "request", "retry", "now"), { maxLength: 4 }).map((a) => a.join(" "));

  const wrap = (item: string, pre: string, post: string): string => `${pre} ${item} ${post}`;

  it("no unix/windows path survives", () => {
    fc.assert(
      fc.property(ident, ident, ident, filler, filler, fc.constantFrom("/Users", "/home", "/var/lib", "/opt"), (user, proj, file, pre, post, root) => {
        const p = `${root}/${user}/${proj}/${file}.ts`;
        const out = redactText(wrap(`${p}:12:5`, pre, post));
        expect(out).not.toContain(user);
        expect(out).not.toContain(proj);
        expect(out).not.toContain(file);
        const w = `C:\\Users\\${user}\\${proj}\\${file}.py`;
        const out2 = redactText(wrap(w, pre, post));
        expect(out2).not.toContain(user);
        expect(out2).not.toContain(file);
      }),
      { numRuns: 200 },
    );
  });
  it("no hostname or ip survives", () => {
    fc.assert(
      fc.property(ident, ident, fc.constantFrom("com", "io", "dev", "internal", "net", "org", "local"), fc.integer({ min: 1, max: 65535 }), filler, filler, fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255), fc.nat(255)), (a, b, tld, port, pre, post, ip) => {
        const host = `${a}.${b}.${tld}`;
        for (const form of [host, `${host}:${port}`, `${ip.join(".")}`, `${ip.join(".")}:${port}`]) {
          const out = redactText(wrap(form, pre, post));
          expect(out).not.toContain(a);
          expect(out).not.toContain(b);
          expect(out).not.toContain(ip.join("."));
        }
      }),
      { numRuns: 200 },
    );
  });
  it("no email survives", () => {
    fc.assert(
      fc.property(ident, ident, fc.constantFrom("com", "io", "co.uk", "dev"), filler, filler, (u, d, tld, pre, post) => {
        const out = redactText(wrap(`${u}.x+tag@${d}.${tld}`, pre, post));
        expect(out).not.toContain(u);
        expect(out).not.toContain(d);
        expect(out).toContain("<email>");
      }),
      { numRuns: 200 },
    );
  });
  it("no user name survives in user= / for user forms", () => {
    fc.assert(
      fc.property(ident, filler, filler, (u, pre, post) => {
        for (const form of [`user=${u}`, `username: ${u}`, `for user "${u}"`, `for user ${u}`, `login=${u}`]) {
          expect(redactText(wrap(form, pre, post))).not.toContain(u);
        }
      }),
      { numRuns: 200 },
    );
  });
  it("no token survives", () => {
    const alnum = (n: number, chars: string) => fc.array(fc.constantFrom(...chars.split("")), { minLength: n, maxLength: n }).map((a) => a.join(""));
    const AZ = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const B62 = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    fc.assert(
      fc.property(alnum(16, AZ), alnum(36, B62), alnum(40, B62), alnum(20, B62), alnum(32, "0123456789abcdef"), filler, filler, (aws, gh, sk, jwtPart, hex, pre, post) => {
        const items = [
          "AKIA" + aws,
          "ghp_" + gh,
          "sk-" + sk,
          `eyJhbGciOiJIUzI1NiJ9.eyJ${jwtPart}.${jwtPart}x`,
          `Bearer ${sk}`,
          `token=${sk}`,
          `api_key: ${hex}`,
          hex,
        ];
        for (const item of items) {
          const secret = item.replace(/^(?:Bearer |token=|api_key: )/, "");
          const out = redactText(wrap(item, pre, post));
          expect(out).not.toContain(secret);
          expect(out).not.toContain(secret.slice(4, 20));
        }
      }),
      { numRuns: 200 },
    );
  });
  it("no long number survives", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1_000_000, max: 9_999_999_999_999 }), filler, filler, (n, pre, post) => {
        expect(redactText(wrap(String(n), pre, post))).not.toContain(String(n));
      }),
      { numRuns: 200 },
    );
  });
  it("redacted output of realistic traces passes the secret scanner", () => {
    for (const t of TRACES) expect(scanForSecrets(redactText(t))).toEqual([]);
  });
});

describe("redact idempotence", () => {
  it("redacting twice equals redacting once", () => {
    for (const t of TRACES) expect(redactText(redactText(t))).toBe(redactText(t));
  });
  it("secret scanner agrees raw traces with credentials are flagged", () => {
    expect(containsSecret(TRACES[2])).toBe(true);
    expect(containsSecret(TRACES[3])).toBe(true);
  });
});
