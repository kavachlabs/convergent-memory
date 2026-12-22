import { describe, expect, it } from "vitest";
import { clientIp } from "../../src/gateway/ratelimit";

const req = (h: Record<string, string>) => new Request("https://x/", { headers: h });

describe("clientIp (N3 residual & R13: fail closed without explicit ADAPTER / TRUSTED_PROXIES)", () => {
  it("trusts cf-connecting-ip under the cloudflare adapter (never falls back to XFF)", () => {
    expect(clientIp(req({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "10.0.0.1" }), { ADAPTER: "cloudflare" })).toBe("203.0.113.9");
    expect(clientIp(req({ "x-forwarded-for": "10.0.0.1" }), { ADAPTER: "cloudflare" })).toBe("unknown");
  });
  it("ignores cf-connecting-ip self-hosted and requires TRUSTED_PROXIES for XFF/x-real-ip", () => {
    const direct = { ADAPTER: "workerd" };
    expect(clientIp(req({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "1.2.3.4, 10.0.0.7" }), direct)).toBe("unknown");
    expect(clientIp(req({ "x-real-ip": "10.0.0.8" }), direct)).toBe("unknown");

    const proxied = { ADAPTER: "workerd", TRUSTED_PROXIES: "198.51.100.80" };
    expect(clientIp(req({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "1.2.3.4, 10.0.0.7" }), proxied)).toBe("10.0.0.7");
    expect(clientIp(req({ "x-forwarded-for": "203.0.113.5, 198.51.100.80" }), proxied)).toBe("203.0.113.5");
    const a = clientIp(req({ "cf-connecting-ip": "203.0.113.1" }), proxied);
    const b = clientIp(req({ "cf-connecting-ip": "203.0.113.2" }), proxied);
    expect(a).toBe(b); // rotating the header no longer yields a fresh bucket
  });
  it("fails closed to unknown when ADAPTER is unset or unknown", () => {
    const headers = { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "10.0.0.7", "x-real-ip": "10.0.0.8" };
    expect(clientIp(req(headers), {})).toBe("unknown");
    expect(clientIp(req(headers), { ADAPTER: "unknown" })).toBe("unknown");
  });
});
