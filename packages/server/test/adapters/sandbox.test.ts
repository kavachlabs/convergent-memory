/** Server SandboxAdapter uses the single shared verdict parser (@cm/shared sandbox.ts); behaviour is unchanged. */
import { parseSandboxVerdict as sharedParse, verdictPasses as sharedPasses } from "@cm/shared";
import { describe, expect, it } from "vitest";
import { parseSandboxVerdict, runSandboxProbe, verdictPasses, type SandboxProbeRequest } from "../../src/adapters/sandbox";

const req: SandboxProbeRequest = {
  probe_id: "p".repeat(26),
  room: "web:demo.rooms.local/x",
  cluster_id: "cls_1",
  error_sig: "b".repeat(64),
  kind: "change_default",
  fix: { symbol: "client.charges.create", option: "timeout", value: 30 },
  version_range: ">=5.0.0 <6",
  risk_tier: 2,
};
const answer = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const env = { SANDBOX_URL: "https://sandbox.test/probe", SANDBOX_TOKEN: "t" };
const pass = { probe_id: req.probe_id, passed: true, before_status: 400, after_status: 200, runner: "r1" };

describe("sandbox adapter", () => {
  it("re-exports the shared parser (one implementation)", () => {
    expect(parseSandboxVerdict).toBe(sharedParse);
    expect(verdictPasses).toBe(sharedPasses);
  });

  it("passes only a validated verdict for this probe showing failure-before / success-after", async () => {
    expect(await runSandboxProbe(env, req, { fetch: answer(pass) })).toBe(true);
    expect(await runSandboxProbe(env, req, { fetch: answer({ ...pass, probe_id: "other" }) })).toBe(false);
    expect(await runSandboxProbe(env, req, { fetch: answer({ ...pass, passed: false }) })).toBe(false);
    expect(await runSandboxProbe(env, req, { fetch: answer({ ...pass, before_status: 200 }) })).toBe(false);
    expect(await runSandboxProbe(env, req, { fetch: answer({ ...pass, after_status: 500 }) })).toBe(false);
    expect(await runSandboxProbe(env, req, { fetch: answer({ ...pass, runner: "bad runner!" }) })).toBe(false);
    expect(await runSandboxProbe(env, req, { fetch: answer(pass, 500) })).toBe(false);
    expect(await runSandboxProbe({}, req, { fetch: answer(pass) })).toBe(false); // no sandbox: fail closed
    const boom = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await runSandboxProbe(env, req, { fetch: boom })).toBe(false);
  });

  it("sends the canonical request with the bearer token", async () => {
    let seen: { url: string; auth: string | null; body: unknown } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify(pass));
    }) as unknown as typeof fetch;
    await runSandboxProbe(env, req, { fetch: f });
    expect(seen).toEqual({ url: env.SANDBOX_URL, auth: "Bearer t", body: req });
  });
});
