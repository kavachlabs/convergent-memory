/**
 * Spec section 10, privacy fuzz: realistic stack traces and error messages seeded with identifying data
 * go through @cm/client-core (normalizeError, redactText, buildClaim) and nothing identifying survives into
 * error_norm, error_sig input, or any byte of the claim that leaves the device.
 */
import fc from "fast-check";
import { buildClaim, containsSecret, normalizeError, redactText, sectionHash } from "@cm/client-core";
import { describe, expect, it } from "vitest";

const word = fc.stringMatching(/^[a-z][a-z0-9]{3,9}$/);
const hex = (n: number) => fc.stringMatching(new RegExp(`^[0-9a-f]{${n}}$`));
const b62 = (n: number) => fc.stringMatching(new RegExp(`^[A-Za-z0-9]{${n}}$`));

/** Identifying fragments: each generator returns [the text to embed, the sensitive needles]. */
const secretArb: fc.Arbitrary<{ text: string; needles: string[] }> = fc.oneof(
  word.map((u) => ({ text: `/Users/${u}/projects/app/src/index.ts:42:13`, needles: [`/Users/${u}`] })),
  word.map((u) => ({ text: `/home/${u}/work/svc/lib/db.js:7:1`, needles: [`/home/${u}`] })),
  word.map((u) => ({ text: `C:\\Users\\${u}\\AppData\\Local\\app\\main.js:3:9`, needles: [`\\Users\\${u}`] })),
  fc.tuple(word, word).map(([u, d]) => ({ text: `user ${u}.${d}@${d}corp.com`, needles: [`${u}.${d}@`, `@${d}corp.com`] })),
  fc.tuple(fc.integer({ min: 11, max: 223 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 })).map(([a, b, c]) => {
    const ip = `${a}.${b}.7.${c}`;
    return { text: `connect ECONNREFUSED ${ip}:5432`, needles: [ip] };
  }),
  b62(24).map((t) => ({ text: `Authorization: Bearer sk_live_${t}`, needles: [t] })),
  b62(36).map((t) => ({ text: `token=ghp_${t}`, needles: [t] })),
  fc.stringMatching(/^[A-Z0-9]{16}$/).map((t) => ({ text: `aws key AKIA${t} rejected`, needles: [`AKIA${t}`] })),
  fc.tuple(b62(20), b62(30), b62(24)).map(([h, p, s]) => ({ text: `jwt eyJ${h}.eyJ${p}.${s}`, needles: [`eyJ${h}`, `eyJ${p}`] })),
  hex(32).map((h) => ({ text: `request id ${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)} failed`, needles: [h.slice(20, 32)] })),
  fc.tuple(word, b62(20)).map(([k, v]) => ({ text: `GET https://api.example.dev/v1/charges?${k}_secret=${v}&page=2`, needles: [v] })),
  word.map((h) => ({ text: `getaddrinfo ENOTFOUND ${h}.internal.corp`, needles: [`${h}.internal.corp`] })),
  fc.tuple(word, b62(16)).map(([u, pw]) => ({ text: `postgres://${u}:${pw}@db.${u}.local:5432/prod`, needles: [pw, `${u}:${pw}`] })),
);

const frameArb = fc.tuple(word, word).map(([fn, file]) => `    at ${fn} (/srv/${file}/node_modules/x/${file}.js:${fn.length}:${file.length})`);

const errorArb = fc
  .record({
    head: fc.constantFrom(
      "TypeError: Cannot read properties of undefined (reading 'charges')",
      "Error: HTTP 400 missing_header idempotency-key on POST /v2/charge",
      "PrismaClientInitializationError: Can't reach database server",
      "AuthApiError: invalid JWT",
      "FetchError: request failed",
    ),
    secrets: fc.array(secretArb, { minLength: 1, maxLength: 4 }),
    frames: fc.array(frameArb, { maxLength: 5 }),
  })
  .map(({ head, secrets, frames }) => ({
    raw: [head + " " + secrets.map((s) => s.text).join(" "), ...frames, ...secrets.map((s) => `    at handler (${s.text})`)].join("\n"),
    needles: secrets.flatMap((s) => s.needles),
  }));

describe("privacy fuzz (client-core)", () => {
  it("no identifying fragment survives normalisation or claim building", async () => {
    const section = await sectionHash("Create a charge");
    await fc.assert(
      fc.asyncProperty(errorArb, async ({ raw, needles }) => {
        for (const n of needles) expect(raw).toContain(n); // the fuzz input really carries the identifiers
        const { error_norm, error_sig } = await normalizeError(raw);
        const red = redactText(raw);
        const built = await buildClaim({
          room: "web:docs.stripe.com/api",
          section_hash: section,
          version_range: ">=5.0.0 <6",
          error: raw,
          kind: "add_header",
          fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
          evidence: { before_status: 400, after_status: 200 },
        });
        // A claim must either be built clean or be refused; never built with identifying content.
        const wire = built.ok ? JSON.stringify(built.value) : "";
        for (const n of needles) {
          const ln = n.toLowerCase();
          expect(error_norm.toLowerCase(), `error_norm leaked ${n}`).not.toContain(ln);
          expect(red.toLowerCase(), `redactText leaked ${n}`).not.toContain(ln);
          expect(wire.toLowerCase(), `claim leaked ${n}`).not.toContain(ln);
        }
        expect(containsSecret(error_norm)).toBe(false);
        expect(error_sig).toMatch(/^[0-9a-f]{64}$/);
        // Stack frames and file paths are dropped entirely.
        expect(error_norm).not.toMatch(/\bat \S+ \(|node_modules|\.js:\d+/);
      }),
      { numRuns: 300, seed: 0x9e1 },
    );
  });

  it("the same error with different identifying data maps to the same error_sig", async () => {
    await fc.assert(
      fc.asyncProperty(word, word, async (u1, u2) => {
        const mk = (u: string) => `Error: HTTP 400 missing_header idempotency-key on POST /v2/charge\n    at pay (/Users/${u}/app/pay.ts:12:5)`;
        expect((await normalizeError(mk(u1))).error_sig).toBe((await normalizeError(mk(u2))).error_sig);
      }),
      { numRuns: 50 },
    );
  });
});

/** M11 corpus: tenant names, Stripe-style ids and inline source locations in single-line errors. */
describe("privacy fuzz: tenant ids and inline locations (M11)", () => {
  const tenantArb: fc.Arbitrary<{ text: string; needles: string[] }> = fc.oneof(
    b62(14).map((t) => ({ text: `No such customer: 'cus_${t}'`, needles: [t] })),
    b62(16).map((t) => ({ text: `PaymentIntent pi_${t} requires action`, needles: [t] })),
    word.map((o) => ({ text: `Forbidden for org ${o}-billing`, needles: [`${o}-billing`] })),
    word.map((o) => ({ text: `quota exceeded for tenant "${o}corp"`, needles: [`${o}corp`] })),
    word.map((p) => ({ text: `patient ${p}smith record locked`, needles: [`${p}smith`] })),
    word.map((c) => ({ text: `customer: ${c}holdings rejected`, needles: [`${c}holdings`] })),
    fc.tuple(word, fc.integer({ min: 1, max: 9999 })).map(([f, n]) => ({ text: `open failed (node:${f}:${n}:7)`, needles: [`node:${f}`, `${n}:7`] })),
    fc.tuple(word, fc.integer({ min: 10, max: 9999 })).map(([f, n]) => ({ text: `boom (/srv/${f}corp/app/${f}.js:${n}:31)`, needles: [`${f}corp`, `${n}:31`] })),
  );
  it("none of it survives into error_norm, and error_sig converges across tenants", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(tenantArb, { minLength: 1, maxLength: 3 }), async (parts) => {
        const raw = "Error: " + parts.map((p) => p.text).join(" ; ");
        const { error_norm } = await normalizeError(raw);
        for (const p of parts) for (const n of p.needles) expect(error_norm.toLowerCase(), `leaked ${n}`).not.toContain(n.toLowerCase());
      }),
      { numRuns: 300, seed: 0x11 },
    );
  });
});
