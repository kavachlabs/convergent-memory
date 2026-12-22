/**
 * Published allowlist (spec section 4/7): v1 serves rooms only for these public developer-docs origins,
 * packages and CLI tools. Everything else is dropped on the client. The list is data so it can be published
 * and versioned; `ALLOWLIST_VERSION` is bumped whenever it changes.
 *
 * Origin entries: "host" (any port), "host:port" (exact), or "*.suffix" (any subdomain of suffix).
 * Package entries: "<registry>/<name>" exact, or "<registry>/<scope>/*" (whole npm scope) or "<registry>/<prefix>*".
 */

import { normalizeOrigin, normalizePackageName, parseRoomId, REGISTRIES, type Registry } from "@cm/shared";

export interface Allowlist {
  version: number;
  origins: readonly string[];
  packages: readonly string[];
  cli: readonly string[];
}

export const ALLOWLIST_VERSION = 2;

export const DEFAULT_ALLOWLIST: Allowlist = Object.freeze({
  version: ALLOWLIST_VERSION,
  origins: Object.freeze([
    // Demo site (T8)
    "demo.rooms.local",
    // Docs origins from the v1 spec target list
    "www.prisma.io",
    "supabase.com",
    "docs.langchain.com",
    "clerk.com",
    "docs.expo.dev",
    "docs.sentry.io",
    "developers.fireblocks.com",
    "developer.incode.com",
    "ai-sdk.dev",
    "platform.claude.com",
    "docs.anthropic.com",
    "platform.openai.com",
    "ai.google.dev",
    "developers.google.com",
    "docs.stripe.com",
    "shopify.dev",
    "auth0.com",
    "modelcontextprotocol.io",
    "viem.sh",
    "v3.viem.sh",
    // v2: Context7 developer-docs ecosystem
    "nextjs.org",
    "react.dev",
    "tailwindcss.com",
    "zod.dev",
    "orm.drizzle.team",
    "trpc.io",
    "vite.dev",
    "vitest.dev",
    "playwright.dev",
    "hono.dev",
    "tanstack.com",
    "www.better-auth.com",
    "better-auth.com",
    "upstash.com",
    "context7.com",
    "developers.cloudflare.com",
    "resend.com",
    "neon.tech",
    "docs.convex.dev",
    "docs.turso.tech",
    "fastapi.tiangolo.com",
    "docs.pydantic.dev",
    "docs.sqlalchemy.org",
    "www.python-httpx.org",
    "docs.litellm.ai",
    "docs.vllm.ai",
    "modal.com",
    "docs.ray.io",
    "docs.astral.sh",
    "docs.rs",
    "pkg.go.dev",
    "astro.build",
    "docs.astro.build",
    "svelte.dev",
    "vuejs.org",
    "nuxt.com",
    "angular.dev",
    "nestjs.com",
    "docs.nestjs.com",
    "fastify.dev",
    "expressjs.com",
    "redux-toolkit.js.org",
    "sdk.vercel.ai",
    "vercel.com",
    "firebase.google.com",
    "docs.aws.amazon.com",
    "docs.github.com",
    // v3: C/C++ ecosystem
    "en.cppreference.com",
    "cmake.org",
    "fmt.dev",
    "www.boost.org",
    "docs.openssl.org",
    "abseil.io",
    "protobuf.dev",
    "grpc.io",
    "json.nlohmann.me",
    "eigen.tuxfamily.org",
    "curl.se",
    "www.sqlite.org",
    "clang.llvm.org",
    "docs.conan.io",
  ]),
  packages: Object.freeze([
    // v1 npm
    "npm/prisma",
    "npm/@prisma/*",
    "npm/@supabase/*",
    "npm/supabase",
    "npm/langchain",
    "npm/@langchain/*",
    "npm/@clerk/*",
    "npm/expo",
    "npm/expo-router",
    "npm/@sentry/*",
    "npm/ai",
    "npm/@ai-sdk/*",
    "npm/@anthropic-ai/*",
    "npm/openai",
    "npm/@google/genai",
    "npm/stripe",
    "npm/@stripe/*",
    "npm/@shopify/*",
    "npm/auth0",
    "npm/@modelcontextprotocol/*",
    "npm/viem",
    // v1 pypi
    "pypi/anthropic",
    "pypi/openai",
    "pypi/stripe",
    "pypi/supabase",
    "pypi/langchain",
    "pypi/auth0-python",
    "pypi/azure-ai-projects",
    "pypi/mcp",
    // v2 npm: Context7 ecosystem
    "npm/next",
    "npm/@next/*",
    "npm/react",
    "npm/react-dom",
    "npm/tailwindcss",
    "npm/@tailwindcss/*",
    "npm/zod",
    "npm/drizzle-orm",
    "npm/drizzle-kit",
    "npm/@trpc/*",
    "npm/vite",
    "npm/vitest",
    "npm/@playwright/*",
    "npm/playwright",
    "npm/hono",
    "npm/@hono/*",
    "npm/@tanstack/*",
    "npm/better-auth",
    "npm/@upstash/*",
    "npm/resend",
    "npm/@neondatabase/*",
    "npm/convex",
    "npm/@libsql/*",
    "npm/astro",
    "npm/svelte",
    "npm/@sveltejs/*",
    "npm/vue",
    "npm/nuxt",
    "npm/@angular/*",
    "npm/@nestjs/*",
    "npm/fastify",
    "npm/express",
    "npm/@reduxjs/*",
    "npm/zustand",
    "npm/lucide-react",
    "npm/@radix-ui/*",
    "npm/cloudflare",
    "npm/wrangler",
    "npm/@cloudflare/*",
    "npm/@aws-sdk/*",
    "npm/firebase",
    "npm/firebase-admin",
    "npm/pg",
    "npm/ioredis",
    "npm/redis",
    "npm/bullmq",
    "npm/elysia",
    "npm/effect",
    "npm/@effect/*",
    "npm/mastra",
    "npm/@mastra/*",
    "npm/tsx",
    "npm/typescript",
    "npm/esbuild",
    "npm/@biomejs/*",
    "npm/oxlint",
    "npm/@vercel/*",
    "npm/@turso/*",
    "npm/@convex-dev/*",
    "npm/@react-email/*",
    "npm/@octokit/*",
    "npm/wagmi",
    "npm/@wagmi/*",
    "npm/@hookform/*",
    "npm/react-hook-form",
    "npm/zod-to-json-schema",
    "npm/kysely",
    "npm/jose",
    "npm/axios",
    "npm/undici",
    "npm/pino",
    "npm/winston",
    // v2 pypi: Context7 ecosystem
    "pypi/fastapi",
    "pypi/pydantic",
    "pypi/pydantic-core",
    "pypi/pydantic-settings",
    "pypi/sqlalchemy",
    "pypi/alembic",
    "pypi/httpx",
    "pypi/litellm",
    "pypi/vllm",
    "pypi/modal",
    "pypi/ray",
    "pypi/uvicorn",
    "pypi/starlette",
    "pypi/pytest",
    "pypi/ruff",
    "pypi/polars",
    "pypi/pandas",
    "pypi/numpy",
    "pypi/google-genai",
    "pypi/langchain-core",
    "pypi/langchain-openai",
    "pypi/langchain-anthropic",
    "pypi/langgraph",
    "pypi/llama-index",
    "pypi/crewai",
    "pypi/redis",
    "pypi/upstash-redis",
    "pypi/boto3",
    "pypi/psycopg",
    "pypi/psycopg2-binary",
    "pypi/asyncpg",
    "pypi/aiohttp",
    "pypi/requests",
    "pypi/celery",
    "pypi/tenacity",
    "pypi/tiktoken",
    "pypi/instructor",
    // v2 crates: Rust ecosystem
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
    "crates/anyhow",
    "crates/thiserror",
    "crates/futures",
    "crates/sea-orm",
    "crates/diesel",
    // v2 go: Go ecosystem
    "go/github.com/gin-gonic/*",
    "go/github.com/gofiber/*",
    "go/github.com/jackc/*",
    "go/github.com/redis/*",
    "go/google.golang.org/*",
    "go/github.com/go-chi/*",
    "go/github.com/labstack/*",
    "go/github.com/spf13/*",
    "go/gorm.io/*",
    // v3 vcpkg & conan: C/C++ ecosystem
    "vcpkg/fmt",
    "vcpkg/boost-asio",
    "vcpkg/boost-beast",
    "vcpkg/boost-cobalt",
    "vcpkg/boost-filesystem",
    "vcpkg/boost-system",
    "vcpkg/openssl",
    "vcpkg/abseil",
    "vcpkg/protobuf",
    "vcpkg/grpc",
    "vcpkg/nlohmann-json",
    "vcpkg/spdlog",
    "vcpkg/catch2",
    "vcpkg/gtest",
    "vcpkg/eigen3",
    "vcpkg/curl",
    "vcpkg/sqlite3",
    "vcpkg/simdjson",
    "vcpkg/arrow",
    "vcpkg/folly",
    "vcpkg/rocksdb",
    "vcpkg/drogon",
    "vcpkg/cpp-httplib",
    "vcpkg/entt",
    "vcpkg/glaze",
    "vcpkg/vcpkg",
    "conan/boost",
    "conan/fmt",
    "conan/openssl",
    "conan/protobuf",
    "conan/grpc",
  ]),
  cli: Object.freeze([
    "supabase",
    "prisma",
    "expo",
    "stripe",
    "wrangler",
    "vercel",
    "sentry-cli",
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
    "cmake",
    "clang-tidy",
    "conan",
    "vcpkg",
  ]),
});

function hostOf(origin: string): string {
  return origin.replace(/:\d{1,5}$/, "");
}

export function isOriginAllowed(origin: string, list: Allowlist = DEFAULT_ALLOWLIST): boolean {
  const o = normalizeOrigin(origin);
  const host = hostOf(o);
  return list.origins.some((e) => {
    const entry = e.toLowerCase();
    if (entry.startsWith("*.")) return host.endsWith(entry.slice(1)) && host.length > entry.length - 1;
    if (/:\d{1,5}$/.test(entry)) return entry === o;
    return entry === host;
  });
}

export function isPackageAllowed(registry: Registry, name: string, list: Allowlist = DEFAULT_ALLOWLIST): boolean {
  if (!REGISTRIES.includes(registry)) return false;
  const id = `${registry}/${normalizePackageName(registry, name)}`.toLowerCase();
  return list.packages.some((e) => {
    const entry = e.toLowerCase();
    if (entry.endsWith("*")) return id.startsWith(entry.slice(0, -1));
    return entry === id;
  });
}

export function isCliAllowed(tool: string, list: Allowlist = DEFAULT_ALLOWLIST): boolean {
  const t = tool.trim().toLowerCase();
  return list.cli.some((e) => e.toLowerCase() === t);
}

/**
 * Server-side gate: is this canonical room id inside the published allowlist? Used by the gateway for every
 * room route so rooms for non-listed origins / packages / tools are never created or read (single source:
 * this file's DEFAULT_ALLOWLIST). A non-canonical or unparseable id is not allowed.
 */
export function isRoomAllowed(roomId: string, list: Allowlist = DEFAULT_ALLOWLIST): boolean {
  const p = parseRoomId(roomId);
  if (!p.ok) return false;
  const k = p.value;
  if (k.surface === "web") return isOriginAllowed(k.origin, list);
  if (k.surface === "pkg") return isPackageAllowed(k.registry, k.name, list);
  return isCliAllowed(k.tool, list);
}
