import { describe, expect, it } from "vitest";
import {
  buildRoomId,
  canonicalSubject,
  cliRoomId,
  isValidRoomId,
  pageRoomId,
  parseRoomId,
  pkgRoomId,
  roomOrigin,
  sectionRoomId,
  webRoomId,
} from "./roomKey";

const H = "a".repeat(64);

describe("room ids", () => {
  it("builds the spec examples", () => {
    expect(webRoomId("docs.example.com", "/quickstart")).toEqual({ ok: true, value: "web:docs.example.com/quickstart" });
    expect(pkgRoomId("npm", "@acme/sdk")).toEqual({ ok: true, value: "pkg:npm/@acme/sdk" });
    expect(cliRoomId("supabase")).toEqual({ ok: true, value: "cli:supabase" });
  });
  it("normalises case, slashes and package spelling", () => {
    expect(webRoomId("Docs.Example.COM", "//quickstart//")).toEqual({ ok: true, value: "web:docs.example.com/quickstart" });
    expect(webRoomId("docs.example.com", "")).toEqual({ ok: true, value: "web:docs.example.com/" });
    expect(webRoomId("localhost:3000", "/a%2fb")).toEqual({ ok: true, value: "web:localhost:3000/a%2Fb" });
    expect(pkgRoomId("pypi", "Google_GenAI")).toEqual({ ok: true, value: "pkg:pypi/google-genai" });
    expect(pkgRoomId("npm", "@Acme/SDK")).toEqual({ ok: true, value: "pkg:npm/@acme/sdk" });
    expect(cliRoomId("Supabase")).toEqual({ ok: true, value: "cli:supabase" });
  });
  it("rejects query strings, fragments, dot segments and junk", () => {
    expect(webRoomId("docs.example.com", "/a?token=1").ok).toBe(false);
    expect(webRoomId("docs.example.com", "/a#b").ok).toBe(false);
    expect(webRoomId("docs.example.com", "/a/../b").ok).toBe(false);
    expect(webRoomId("https://docs.example.com", "/a").ok).toBe(false);
    expect(webRoomId("docs.example.com", "/a b").ok).toBe(false);
    expect(webRoomId("docs.example.com", "/x", "nothex").ok).toBe(false);
    expect(pkgRoomId("npm", "../evil").ok).toBe(false);
    expect(cliRoomId("rm -rf").ok).toBe(false);
    expect(buildRoomId({ surface: "pkg", registry: "cpan" as never, name: "x" }).ok).toBe(false);
  });
  it("parses and round-trips", () => {
    for (const id of [
      "web:docs.example.com/quickstart",
      "web:docs.example.com/",
      `web:docs.example.com/quickstart#s=${H}`,
      "pkg:npm/@acme/sdk",
      "pkg:go/github.com/acme/sdk",
      "pkg:maven/com.acme:sdk",
      "cli:supabase",
    ]) {
      const r = parseRoomId(id);
      expect(r.ok, id).toBe(true);
      if (r.ok) expect(r.value.surface + ":" + canonicalSubject(r.value)).toBe(id);
    }
  });
  it("rejects non-canonical spellings so one room has one name", () => {
    for (const id of [
      "web:Docs.example.com/quickstart",
      "web:docs.example.com/quickstart/",
      "web:docs.example.com",
      "web:docs.example.com/a#frag",
      "pkg:npm/@Acme/sdk",
      "pkg:npm",
      "cli:Supabase",
      "ftp:x",
      "nocolon",
    ]) {
      expect(isValidRoomId(id), id).toBe(false);
    }
    expect(parseRoomId(42).ok).toBe(false);
  });
  it("origin and section helpers", () => {
    expect(roomOrigin("web:docs.example.com/quickstart")).toBe("docs.example.com");
    expect(roomOrigin("pkg:npm/x")).toBeNull();
    expect(pageRoomId(`web:docs.example.com/q#s=${H}`)).toBe("web:docs.example.com/q");
    expect(sectionRoomId("web:docs.example.com/q", H)).toEqual({ ok: true, value: `web:docs.example.com/q#s=${H}` });
    expect(sectionRoomId("cli:x", H).ok).toBe(false);
  });
});
