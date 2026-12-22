import { describe, expect, it } from "vitest";
import { independenceKey, independentCount } from "./independence";

describe("independenceKey (R1)", () => {
  it("maps dns orgs to their registrable domain (PSL, ICANN section)", () => {
    expect(independenceKey("dns:a1.attacker.com")).toBe("dns:attacker.com");
    expect(independenceKey("dns:attacker.com")).toBe("dns:attacker.com");
    expect(independenceKey("dns:x.y.example.co.uk")).toBe("dns:example.co.uk");
    expect(independenceKey("dns:foo.bar.com.au")).toBe("dns:bar.com.au");
  });
  it("groups private-section suffixes (free subdomain services) under the service's domain", () => {
    expect(independenceKey("dns:alice.github.io")).toBe(independenceKey("dns:bob.github.io"));
  });
  it("leaves gh orgs alone", () => {
    expect(independenceKey("gh:acme")).toBe("gh:acme");
  });
  it("counts siblings once", () => {
    expect(independentCount(["dns:a.x.com", "dns:b.x.com", "dns:x.com", "gh:x", "dns:y.org"])).toBe(3);
  });
});
