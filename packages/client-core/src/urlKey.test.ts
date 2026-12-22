import { describe, expect, it } from "vitest";
import { ALLOWLIST_VERSION, DEFAULT_ALLOWLIST, isCliAllowed, isOriginAllowed, isPackageAllowed, isRoomAllowed, type Allowlist } from "./allowlist";
import { roomForCli, roomForPackage, roomForTarget, roomForUrl, roomForUrlSection, stripUrl } from "./urlKey";

describe("stripUrl", () => {
  it("drops query, fragment, userinfo, default port, trailing slash", () => {
    expect(stripUrl("https://user:pw@Docs.Stripe.com:443/api/charges/?expand=a&token=abc#section")).toEqual({
      origin: "docs.stripe.com",
      path: "/api/charges",
    });
  });
  it("keeps non-default ports", () => {
    expect(stripUrl("http://demo.rooms.local:8787/quickstart")).toEqual({ origin: "demo.rooms.local:8787", path: "/quickstart" });
  });
  it("removes session ids in path params and segments", () => {
    expect(stripUrl("https://docs.x.com/a;jsessionid=ABC123/b?x=1")?.path).toBe("/a/b");
    expect(stripUrl("https://docs.x.com/(S(abcdefghij0123456789))/guide")?.path).toBe("/guide");
    expect(stripUrl("https://docs.x.com/reset/3f2504e0-4f89-11d3-9a0c-0305e82c3301/start")?.path).toBe("/reset/start");
    expect(stripUrl("https://docs.x.com/cb/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sigsigsigsig/x")?.path).toBe("/cb/x");
  });
  it("normalises dot segments, index, slashes and percent case", () => {
    expect(stripUrl("https://docs.x.com//a/./b/../c/index.html")?.path).toBe("/a/c");
    expect(stripUrl("https://docs.x.com/a%2fb")?.path).toBe("/a%2Fb");
    expect(stripUrl("https://docs.x.com")?.path).toBe("/");
  });
  it("rejects non-http and garbage", () => {
    expect(stripUrl("ftp://docs.x.com/a")).toBeNull();
    expect(stripUrl("javascript:alert(1)")).toBeNull();
    expect(stripUrl("not a url")).toBeNull();
    expect(stripUrl("chrome://extensions")).toBeNull();
  });
});

describe("room ids", () => {
  it("keys the demo site", () => {
    expect(roomForUrl("https://demo.rooms.local/quickstart?utm=1#x")).toBe("web:demo.rooms.local/quickstart");
    expect(roomForUrl("http://demo.rooms.local:8787/docs/auth")).toBe("web:demo.rooms.local:8787/docs/auth");
  });
  it("query/fragment/session variants key the same room", () => {
    const base = roomForUrl("https://docs.stripe.com/api/charges");
    expect(base).toBe("web:docs.stripe.com/api/charges");
    for (const u of [
      "https://docs.stripe.com/api/charges?lang=node",
      "https://DOCS.stripe.com/api/charges/#create",
      "https://docs.stripe.com/api/charges;jsessionid=XYZ?sid=1",
    ])
      expect(roomForUrl(u)).toBe(base);
  });
  it("returns null for non-allowlisted origins", () => {
    expect(roomForUrl("https://evil.example.org/quickstart")).toBeNull();
    expect(roomForUrl("https://docs.stripe.com.evil.org/x")).toBeNull();
    expect(roomForUrl("https://notdocs.stripe.com/x")).toBeNull();
    expect(roomForUrl("https://mail.google.com/mail/u/0/#inbox")).toBeNull();
  });
  it("returns null when the path cannot be keyed canonically", () => {
    expect(roomForUrl("https://docs.stripe.com/a(b)")).toBeNull();
  });
  it("builds section rooms", () => {
    const h = "b".repeat(64);
    expect(roomForUrlSection("https://demo.rooms.local/q?x=1", h)).toBe(`web:demo.rooms.local/q#s=${h}`);
    expect(roomForUrlSection("https://evil.org/q", h)).toBeNull();
  });
  it("keys packages and cli tools through the allowlist", () => {
    expect(roomForPackage("npm/@anthropic-ai/sdk")).toBe("pkg:npm/@anthropic-ai/sdk");
    expect(roomForPackage("npm/Stripe")).toBe("pkg:npm/stripe");
    expect(roomForPackage("pypi/anthropic")).toBe("pkg:pypi/anthropic");
    expect(roomForPackage("npm/left-pad")).toBeNull();
    expect(roomForPackage("npm/@anthropic-ai-evil/sdk")).toBeNull();
    expect(roomForPackage("cargo/serde")).toBeNull();
    expect(roomForPackage("nonsense")).toBeNull();
    expect(roomForCli("supabase")).toBe("cli:supabase");
    expect(roomForCli("rm")).toBeNull();
  });
  it("roomForTarget dispatches", () => {
    expect(roomForTarget({ url: "https://demo.rooms.local/x" })).toBe("web:demo.rooms.local/x");
    expect(roomForTarget({ package: "npm/openai" })).toBe("pkg:npm/openai");
    expect(roomForTarget({ cli: "prisma" })).toBe("cli:prisma");
    expect(roomForTarget({ cli: "bash" })).toBeNull();
  });
});

describe("allowlist", () => {
  it("is version 2 and keeps unique, canonical origins, packages, and cli entries", () => {
    expect(ALLOWLIST_VERSION).toBe(2);
    expect(DEFAULT_ALLOWLIST.version).toBe(2);
    expect(DEFAULT_ALLOWLIST.origins).toContain("demo.rooms.local");
    expect(DEFAULT_ALLOWLIST.origins).toContain("docs.stripe.com");
    expect(DEFAULT_ALLOWLIST.origins.length).toBeGreaterThanOrEqual(65);
    expect(DEFAULT_ALLOWLIST.packages.length).toBeGreaterThanOrEqual(150);
    expect(DEFAULT_ALLOWLIST.cli.length).toBeGreaterThanOrEqual(25);
    expect(new Set(DEFAULT_ALLOWLIST.origins).size).toBe(DEFAULT_ALLOWLIST.origins.length);
    expect(new Set(DEFAULT_ALLOWLIST.packages).size).toBe(DEFAULT_ALLOWLIST.packages.length);
    expect(new Set(DEFAULT_ALLOWLIST.cli).size).toBe(DEFAULT_ALLOWLIST.cli.length);
  });

  it("every entry in DEFAULT_ALLOWLIST keys a valid canonical room accepted by isRoomAllowed", () => {
    for (const origin of DEFAULT_ALLOWLIST.origins) {
      const host = origin.startsWith("*.") ? `docs.${origin.slice(2)}` : origin;
      const room = roomForUrl(`https://${host}/docs/getting-started`);
      expect(room, `origin ${origin}`).toBe(`web:${host}/docs/getting-started`);
      expect(isRoomAllowed(room!), `isRoomAllowed(${room})`).toBe(true);
    }
    for (const pattern of DEFAULT_ALLOWLIST.packages) {
      const sample = pattern.endsWith("/*") ? `${pattern.slice(0, -2)}/core` : pattern.endsWith("*") ? `${pattern.slice(0, -1)}core` : pattern;
      const room = roomForPackage(sample);
      expect(room, `package ${pattern} -> ${sample}`).toBe(`pkg:${sample}`);
      expect(isRoomAllowed(room!), `isRoomAllowed(${room})`).toBe(true);
    }
    for (const tool of DEFAULT_ALLOWLIST.cli) {
      const room = roomForCli(tool);
      expect(room, `cli ${tool}`).toBe(`cli:${tool}`);
      expect(isRoomAllowed(room!), `isRoomAllowed(${room})`).toBe(true);
    }
  });

  it("covers v2 Context7 developer ecosystem across web, npm, pypi, crates, go, and cli", () => {
    // web docs origins
    for (const [url, expected] of [
      ["https://nextjs.org/docs/app/api-reference?utm=1#top", "web:nextjs.org/docs/app/api-reference"],
      ["https://react.dev/reference/react/useActionState", "web:react.dev/reference/react/useActionState"],
      ["https://tailwindcss.com/docs/installation", "web:tailwindcss.com/docs/installation"],
      ["https://zod.dev/v4", "web:zod.dev/v4"],
      ["https://orm.drizzle.team/docs/overview", "web:orm.drizzle.team/docs/overview"],
      ["https://upstash.com/docs/redis/overall/getstarted", "web:upstash.com/docs/redis/overall/getstarted"],
      ["https://context7.com/vercel/next.js", "web:context7.com/vercel/next.js"],
      ["https://fastapi.tiangolo.com/tutorial/", "web:fastapi.tiangolo.com/tutorial"],
      ["https://docs.pydantic.dev/latest/concepts/models/", "web:docs.pydantic.dev/latest/concepts/models"],
      ["https://docs.rs/axum/latest/axum/", "web:docs.rs/axum/latest/axum"],
      ["https://pkg.go.dev/github.com/jackc/pgx/v5", "web:pkg.go.dev/github.com/jackc/pgx/v5"],
    ] as const) {
      expect(roomForUrl(url)).toBe(expected);
      expect(isRoomAllowed(expected)).toBe(true);
    }

    // npm exact + scoped wildcards
    for (const spec of [
      "npm/next",
      "npm/@next/env",
      "npm/react",
      "npm/react-dom",
      "npm/tailwindcss",
      "npm/@tailwindcss/vite",
      "npm/zod",
      "npm/drizzle-orm",
      "npm/drizzle-kit",
      "npm/@trpc/server",
      "npm/vite",
      "npm/vitest",
      "npm/@playwright/test",
      "npm/playwright",
      "npm/hono",
      "npm/@hono/zod-validator",
      "npm/@tanstack/react-query",
      "npm/better-auth",
      "npm/@upstash/redis",
      "npm/@upstash/qstash",
      "npm/resend",
      "npm/@neondatabase/serverless",
      "npm/convex",
      "npm/@libsql/client",
      "npm/effect",
      "npm/@effect/platform",
      "npm/mastra",
      "npm/@mastra/core",
      "npm/@biomejs/biome",
      "npm/oxlint",
    ]) {
      expect(roomForPackage(spec)).toBe(`pkg:${spec}`);
      expect(isRoomAllowed(`pkg:${spec}`)).toBe(true);
    }

    // pypi (including PEP 503 underscore normalisation)
    expect(roomForPackage("pypi/pydantic_core")).toBe("pkg:pypi/pydantic-core");
    expect(roomForPackage("pypi/upstash_redis")).toBe("pkg:pypi/upstash-redis");
    expect(roomForPackage("pypi/google_genai")).toBe("pkg:pypi/google-genai");
    for (const spec of [
      "pypi/fastapi",
      "pypi/pydantic",
      "pypi/pydantic-settings",
      "pypi/sqlalchemy",
      "pypi/alembic",
      "pypi/httpx",
      "pypi/litellm",
      "pypi/vllm",
      "pypi/modal",
      "pypi/ray",
      "pypi/uvicorn",
      "pypi/pytest",
      "pypi/ruff",
      "pypi/polars",
      "pypi/langgraph",
      "pypi/llama-index",
      "pypi/crewai",
      "pypi/boto3",
      "pypi/psycopg",
    ]) {
      expect(roomForPackage(spec)).toBe(`pkg:${spec}`);
      expect(isRoomAllowed(`pkg:${spec}`)).toBe(true);
    }

    // crates (Rust)
    for (const spec of [
      "crates/tokio",
      "crates/axum",
      "crates/serde",
      "crates/serde_json",
      "crates/reqwest",
      "crates/sqlx",
      "crates/clap",
      "crates/tracing",
      "crates/tonic",
      "crates/tower",
      "crates/hyper",
    ]) {
      expect(roomForPackage(spec)).toBe(`pkg:${spec}`);
      expect(isRoomAllowed(`pkg:${spec}`)).toBe(true);
    }

    // go modules (wildcard module prefixes)
    for (const spec of [
      "go/github.com/gin-gonic/gin",
      "go/github.com/gofiber/fiber/v2",
      "go/github.com/jackc/pgx/v5",
      "go/github.com/redis/go-redis/v9",
      "go/google.golang.org/grpc",
    ]) {
      expect(roomForPackage(spec)).toBe(`pkg:${spec}`);
      expect(isRoomAllowed(`pkg:${spec}`)).toBe(true);
    }

    // cli tools
    for (const tool of [
      "next",
      "vite",
      "vitest",
      "playwright",
      "tsc",
      "pnpm",
      "bun",
      "deno",
      "uv",
      "ruff",
      "pytest",
      "cargo",
      "go",
      "docker",
      "gh",
      "flyctl",
      "turso",
      "convex",
      "drizzle-kit",
    ]) {
      expect(roomForCli(tool)).toBe(`cli:${tool}`);
      expect(isRoomAllowed(`cli:${tool}`)).toBe(true);
    }
  });

  it("supports wildcard and exact-port entries", () => {
    const l: Allowlist = { version: 1, origins: ["*.acme.dev", "x.test:9000"], packages: ["npm/@acme/*", "pypi/acme*"], cli: ["acme"] };
    expect(isOriginAllowed("docs.acme.dev", l)).toBe(true);
    expect(isOriginAllowed("acme.dev", l)).toBe(false);
    expect(isOriginAllowed("evilacme.dev", l)).toBe(false);
    expect(isOriginAllowed("x.test:9000", l)).toBe(true);
    expect(isOriginAllowed("x.test:9001", l)).toBe(false);
    expect(isPackageAllowed("npm", "@acme/sdk", l)).toBe(true);
    expect(isPackageAllowed("npm", "@acmex/sdk", l)).toBe(false);
    expect(isPackageAllowed("pypi", "acme-core", l)).toBe(true);
    expect(isCliAllowed("ACME", l)).toBe(true);
    expect(roomForUrl("https://docs.acme.dev/start", l)).toBe("web:docs.acme.dev/start");
  });
});

describe("isRoomAllowed", () => {
  it("accepts allowlisted web, pkg and cli rooms and rejects the rest", () => {
    expect(isRoomAllowed("web:docs.stripe.com/api")).toBe(true);
    expect(isRoomAllowed("web:nextjs.org/docs/app")).toBe(true);
    expect(isRoomAllowed("pkg:npm/@prisma/client")).toBe(true);
    expect(isRoomAllowed("pkg:pypi/fastapi")).toBe(true);
    expect(isRoomAllowed("pkg:crates/serde_json")).toBe(true);
    expect(isRoomAllowed("pkg:go/github.com/jackc/pgx/v5")).toBe(true);
    expect(isRoomAllowed("cli:supabase")).toBe(true);
    expect(isRoomAllowed("cli:uv")).toBe(true);
    expect(isRoomAllowed("web:evil.example.com/x")).toBe(false);
    expect(isRoomAllowed("pkg:npm/left-pad")).toBe(false);
    expect(isRoomAllowed("pkg:crates/unlisted_crate")).toBe(false);
    expect(isRoomAllowed("pkg:go/github.com/evil/pkg")).toBe(false);
    expect(isRoomAllowed("cli:rm")).toBe(false);
    expect(isRoomAllowed("garbage")).toBe(false);
  });
});
