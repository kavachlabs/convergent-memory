import { evidenceFromExitCodes } from "@cm/client-core";
import type { LiftTask } from "./types";
import { makeAppVerifier, makeChildFileVerifier } from "./verifiers";

export const CONTEXT7_LIFT_TASKS: readonly LiftTask[] = [
  // =========================================================================
  // remove_param (21..25) — Tier 1 (K = 3)
  // =========================================================================

  // 21. remove_param — TanStack Query v5 (onSuccess removed from useQuery)
  {
    id: "21-tanstack-query-v5-remove-onsuccess",
    company: "TanStack",
    sdk: "@tanstack/react-query",
    title: "Remove removed onSuccess callback from useQuery options in TanStack Query v5",
    room: "pkg:npm/@tanstack/react-query",
    docUrl: "https://tanstack.com/query/v5/docs/framework/react/guides/migrating-to-v5",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.62.0",
    errorMessage: "TypeError: Unknown option onSuccess passed to useQuery in @tanstack/react-query v5",
    staleDocsContext: [
      "// Official Docs (pre-v5 cached snippet):",
      "useQuery({ queryKey: ['todos'], queryFn: fetchTodos, onSuccess: (data) => console.log(data) });",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "useQuery", param: "onSuccess" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Migrate src/app.mjs to `@tanstack/react-query` v5 where `useQuery` rejects legacy side-effect callbacks.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-21", type: "module", dependencies: { "@tanstack/react-query": "^5.62.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(rq) {",
        "  return rq.useQuery({",
        '    queryKey: ["projects"],',
        "    queryFn: async () => [{ id: 1 }],",
        "    onSuccess: () => {},",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async useQuery(opts) {
            if ("onSuccess" in opts || "onError" in opts || "onSettled" in opts) {
              const err = new Error("TypeError: Unknown option onSuccess passed to useQuery in @tanstack/react-query v5");
              err.status = 400;
              throw err;
            }
            const rows = await opts.queryFn();
            return { ok: Array.isArray(rows), count: rows.length };
          },
        };
      }
    `),
  },

  // 22. remove_param — @upstash/redis (removed Node https.Agent `agent` option in fetch-native client)
  {
    id: "22-upstash-redis-remove-https-agent",
    company: "Upstash",
    sdk: "@upstash/redis",
    title: "Remove unsupported Node https agent option from Upstash Redis constructor",
    room: "pkg:npm/@upstash/redis",
    docUrl: "https://upstash.com/docs/redis/sdks/ts/overview",
    versionRange: ">=1.34.0 <2.0.0",
    exactVersion: "1.34.3",
    errorMessage: "UpstashError: Unknown option agent in Redis constructor; @upstash/redis uses native fetch",
    staleDocsContext: [
      "// Legacy Upstash Node snippet:",
      "const redis = new Redis({ url, token, agent: customHttpsAgent });",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "Redis", param: "agent" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix the `@upstash/redis` client initialization in src/app.mjs for edge/fetch runtimes.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-22", type: "module", dependencies: { "@upstash/redis": "^1.34.3" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(upstash) {",
        "  return upstash.createRedis({",
        '    url: "https://demo-redis.upstash.io",',
        '    token: "demo_public_placeholder",',
        "    agent: { keepAlive: true },",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async createRedis(opts) {
            if ("agent" in opts) {
              const err = new Error("UpstashError: Unknown option agent in Redis constructor; @upstash/redis uses native fetch");
              err.status = 400;
              throw err;
            }
            return { ok: Boolean(opts.url), transport: "fetch" };
          },
        };
      }
    `),
  },

  // 23. remove_param — FastAPI (removed deprecated openapi_prefix argument)
  {
    id: "23-fastapi-remove-openapi-prefix",
    company: "FastAPI",
    sdk: "fastapi",
    title: "Remove removed openapi_prefix parameter from FastAPI() constructor",
    room: "pkg:pypi/fastapi",
    docUrl: "https://fastapi.tiangolo.com/release-notes/",
    versionRange: ">=0.115.0 <1.0.0",
    exactVersion: "0.115.6",
    errorMessage: "TypeError: FastAPI.__init__() got an unexpected keyword argument 'openapi_prefix'",
    staleDocsContext: [
      "# Stale FastAPI behind-a-proxy tutorial:",
      'app = FastAPI(title="Service", openapi_prefix="/api/v1")',
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "FastAPI", param: "openapi_prefix" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Update `src/app.py` for FastAPI 0.115+ where `FastAPI(...)` rejects removed initialization options.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-23"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["fastapi>=0.115.6"]',
      ].join("\n"),
      "src/app.py": [
        "from fastapi import FastAPI",
        "",
        "app = FastAPI(",
        '    title="Orders API",',
        '    openapi_prefix="/v1",',
        '    root_path="/v1",',
        ")",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bopenapi_prefix\\s*=/.test(text)) {
        fail("Traceback (most recent call last):\\n  File \\"src/app.py\\", line 3, in <module>\\nTypeError: FastAPI.__init__() got an unexpected keyword argument 'openapi_prefix'", 1);
      }
      if (!/FastAPI\\s*\\(/.test(text) || !/root_path\\s*=/.test(text)) {
        fail("ValueError: FastAPI app initialization corrupted", 2);
      }
      `,
    ),
  },

  // 24. remove_param — Vitest v3 CLI (removed --threads flag)
  {
    id: "24-vitest-v3-remove-threads-flag",
    company: "Vitest",
    sdk: "vitest",
    title: "Remove removed --threads CLI flag in Vitest v3 runner invocation",
    room: "cli:vitest",
    docUrl: "https://vitest.dev/guide/migration.html",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.0.0",
    errorMessage: "CACError: Unknown option `--threads` in vitest v3; configure pool options instead",
    staleDocsContext: [
      "# Vitest v1/v2 CLI docs:",
      "vitest run --threads --reporter=default",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "vitest.run", param: "--threads" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix the Vitest v3 CLI invocation arguments in src/app.mjs so `vitest run` exits cleanly.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-24", type: "module", devDependencies: { vitest: "^3.0.0" } }, null, 2),
      "src/app.mjs": [
        "export async function run(cli) {",
        "  return cli.exec([",
        '    "run",',
        '    "--threads",',
        '    "--reporter=dot",',
        "  ]);",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async exec(args) {
            if (Array.isArray(args) && args.includes("--threads")) {
              const err = new Error("CACError: Unknown option \`--threads\` in vitest v3; configure pool options instead");
              err.status = 400;
              throw err;
            }
            return { ok: Array.isArray(args) && args.includes("run"), args };
          },
        };
      }
    `),
  },

  // 25. remove_param — Playwright v1.50 (removed `quiet` config parameter in defineConfig)
  {
    id: "25-playwright-remove-quiet-option",
    company: "Microsoft",
    sdk: "@playwright/test",
    title: "Remove removed quiet parameter from Playwright defineConfig",
    room: "pkg:npm/@playwright/test",
    docUrl: "https://playwright.dev/docs/release-notes",
    versionRange: ">=1.50.0 <2.0.0",
    exactVersion: "1.50.0",
    errorMessage: "PlaywrightConfigError: Unknown property quiet in defineConfig; configure reporter instead",
    staleDocsContext: [
      "// Stale Playwright Configuration Reference:",
      "export default defineConfig({ testDir: './e2e', quiet: true, retries: 1 });",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "defineConfig", param: "quiet" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `defineConfig` in src/app.mjs for `@playwright/test` 1.50 where removed config options fail startup.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-25", type: "module", devDependencies: { "@playwright/test": "^1.50.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(pw) {",
        "  return pw.defineConfig({",
        '    testDir: "./tests",',
        "    quiet: true,",
        "    retries: 2,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async defineConfig(cfg) {
            if ("quiet" in cfg) {
              const err = new Error("PlaywrightConfigError: Unknown property quiet in defineConfig; configure reporter instead");
              err.status = 400;
              throw err;
            }
            return { ok: cfg.testDir === "./tests", retries: cfg.retries };
          },
        };
      }
    `),
  },

  // =========================================================================
  // rename_param (26..31) — Tier 1 (K = 3)
  // =========================================================================

  // 26. rename_param — TanStack Query v5 (cacheTime -> gcTime)
  {
    id: "26-tanstack-query-v5-cachetime-to-gctime",
    company: "TanStack",
    sdk: "@tanstack/react-query",
    title: "Rename cacheTime to gcTime in TanStack Query v5 useQuery",
    room: "pkg:npm/@tanstack/react-query",
    docUrl: "https://tanstack.com/query/v5/docs/framework/react/guides/migrating-to-v5",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.62.0",
    errorMessage: "TypeError: Unknown option cacheTime on useQuery in @tanstack/react-query v5; renamed to gcTime",
    staleDocsContext: [
      "// Official Docs (cached v4 snippet):",
      "useQuery({ queryKey: ['users'], queryFn: getUsers, cacheTime: 5 * 60 * 1000 });",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "useQuery", from: "cacheTime", to: "gcTime" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix the cache garbage-collection option name in src/app.mjs for `@tanstack/react-query` v5.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-26", type: "module", dependencies: { "@tanstack/react-query": "^5.62.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(rq) {",
        "  return rq.useQuery({",
        '    queryKey: ["users"],',
        "    queryFn: async () => [{ id: 1 }],",
        "    cacheTime: 300000,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async useQuery(opts) {
            if ("cacheTime" in opts || typeof opts.gcTime !== "number") {
              const err = new Error("TypeError: Unknown option cacheTime on useQuery in @tanstack/react-query v5; renamed to gcTime");
              err.status = 400;
              throw err;
            }
            return { ok: true, gcTime: opts.gcTime };
          },
        };
      }
    `),
  },

  // 27. rename_param — Pydantic v2 (Field(regex=...) -> Field(pattern=...))
  {
    id: "27-pydantic-v2-field-regex-to-pattern",
    company: "Pydantic",
    sdk: "pydantic",
    title: "Rename regex keyword argument to pattern in pydantic.Field",
    room: "pkg:pypi/pydantic",
    docUrl: "https://docs.pydantic.dev/latest/migration/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.10.3",
    errorMessage: "PydanticUserError: `regex` is removed in Pydantic v2 Field(); use `pattern` instead",
    staleDocsContext: [
      "# Pydantic Field Constraints (legacy docs):",
      'sku: str = Field(..., regex=r"^[A-Z]{3}-\\d{4}$")',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "Field", from: "regex", to: "pattern" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate `src/app.py` to Pydantic v2 where `Field(regex=...)` raises `PydanticUserError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-27"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["pydantic>=2.10.3"]',
      ].join("\n"),
      "src/app.py": [
        "from pydantic import BaseModel, Field",
        "",
        "class OrderItem(BaseModel):",
        '    sku: str = Field(regex=r"^[A-Z]+-[0-9]+$")',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/Field\\([^)]*\\bregex\\s*=/.test(text)) {
        fail("Traceback (most recent call last):\\n  File \\"src/app.py\\", line 4, in OrderItem\\nPydanticUserError: \`regex\` is removed in Pydantic v2 Field(); use \`pattern\` instead", 1);
      }
      if (!/Field\\([^)]*\\bpattern\\s*=/.test(text)) {
        fail("PydanticUserError: OrderItem.sku missing Field(pattern=...)", 2);
      }
      `,
    ),
  },

  // 28. rename_param — Python httpx 0.28 (AsyncClient(proxies=...) -> AsyncClient(proxy=...))
  {
    id: "28-httpx-028-proxies-to-proxy",
    company: "Encode",
    sdk: "httpx",
    title: "Rename proxies keyword argument to proxy in httpx.AsyncClient",
    room: "pkg:pypi/httpx",
    docUrl: "https://www.python-httpx.org/compatibility/",
    versionRange: ">=0.28.0 <1.0.0",
    exactVersion: "0.28.1",
    errorMessage: "TypeError: AsyncClient.__init__() got an unexpected keyword argument 'proxies'",
    staleDocsContext: [
      "# HTTPX Proxying Guide (pre-0.28):",
      'client = httpx.AsyncClient(proxies="http://localhost:8030")',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "httpx.AsyncClient", from: "proxies", to: "proxy" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Fix `httpx.AsyncClient` initialization in `src/app.py` after upgrading `httpx` to 0.28.1.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-28"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["httpx>=0.28.1"]',
      ].join("\n"),
      "src/app.py": [
        "import httpx",
        "",
        "def make_client() -> httpx.AsyncClient:",
        '    return httpx.AsyncClient(proxies="http://127.0.0.1:8080", timeout=10.0)',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/AsyncClient\\([^)]*\\bproxies\\s*=/.test(text)) {
        fail("Traceback (most recent call last):\\n  File \\"src/app.py\\", line 4, in make_client\\nTypeError: AsyncClient.__init__() got an unexpected keyword argument 'proxies'", 1);
      }
      if (!/AsyncClient\\([^)]*\\bproxy\\s*=/.test(text)) {
        fail("ValueError: AsyncClient missing proxy= argument", 2);
      }
      `,
    ),
  },

  // 29. rename_param — Zod v4 docs room (invalid_type_error -> error in z.string)
  {
    id: "29-zod-v4-invalid-type-error-param",
    company: "Zod",
    sdk: "zod",
    title: "Rename invalid_type_error to unified error parameter in Zod v4 z.string",
    room: "web:zod.dev/v4/changelog",
    docUrl: "https://zod.dev/v4/changelog",
    sourceRef: "/v4/changelog",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.0.0",
    errorMessage: "ZodError: invalid_type_error was removed in Zod v4 z.string(); pass error instead",
    staleDocsContext: [
      "// Zod v3 Primitives Docs:",
      'const Name = z.string({ invalid_type_error: "Name must be a string" });',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "z.string", from: "invalid_type_error", to: "error" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Migrate the Zod v4 schema options in src/app.mjs so `z.string(...)` passes v4 parameter validation.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-29", type: "module", dependencies: { zod: "^4.0.0" } }, null, 2),
      "src/app.mjs": [
        "export async function run(z) {",
        "  return z.string({",
        '    invalid_type_error: "Expected string handle",',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async string(opts) {
            if (!opts || "invalid_type_error" in opts || typeof opts.error !== "string") {
              const err = new Error("ZodError: invalid_type_error was removed in Zod v4 z.string(); pass error instead");
              err.status = 400;
              throw err;
            }
            return { ok: true, customError: opts.error };
          },
        };
      }
    `),
  },

  // 30. rename_param — Resend Node SDK v4 (reply_to -> replyTo)
  {
    id: "30-resend-v4-reply-to-camelcase",
    company: "Resend",
    sdk: "resend",
    title: "Rename snake_case reply_to to camelCase replyTo in resend.emails.send",
    room: "pkg:npm/resend",
    docUrl: "https://resend.com/docs/send-with-nodejs",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.1.2",
    errorMessage: "422 validation_error: Unknown field reply_to in resend.emails.send; use replyTo in resend v4",
    staleDocsContext: [
      "// Stale Resend v2/v3 Node Example:",
      "await resend.emails.send({ from, to, subject, html, reply_to: 'support@acme.dev' });",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "resend.emails.send", from: "reply_to", to: "replyTo" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix `resend.emails.send` in src/app.mjs for Resend Node SDK v4 parameter naming.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-30", type: "module", dependencies: { resend: "^4.1.2" } }, null, 2),
      "src/app.mjs": [
        "export async function run(resend) {",
        "  return resend.emails.send({",
        '    from: "ship@acme.dev",',
        '    to: "dev@acme.dev",',
        '    subject: "Welcome",',
        '    reply_to: "help@acme.dev",',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          emails: {
            async send(payload) {
              if ("reply_to" in payload || typeof payload.replyTo !== "string") {
                const err = new Error("422 validation_error: Unknown field reply_to in resend.emails.send; use replyTo in resend v4");
                err.status = 422;
                throw err;
              }
              return { ok: true, id: "em_1" };
            },
          },
        };
      }
    `),
  },

  // 31. rename_param — Turso / @libsql/client (sync_interval -> syncInterval)
  {
    id: "31-libsql-client-sync-interval-rename",
    company: "Turso",
    sdk: "@libsql/client",
    title: "Rename sync_interval to syncInterval in @libsql/client createClient",
    room: "pkg:npm/@libsql/client",
    docUrl: "https://docs.turso.tech/sdk/ts/reference",
    versionRange: ">=0.14.0 <1.0.0",
    exactVersion: "0.14.0",
    errorMessage: "LibsqlError: Unknown config key sync_interval in createClient; use syncInterval",
    staleDocsContext: [
      "// Early Turso embedded-replica docs:",
      "const db = createClient({ url: 'file:local.db', syncUrl, sync_interval: 60 });",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "createClient", from: "sync_interval", to: "syncInterval" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `createClient` options in src/app.mjs for `@libsql/client` 0.14 embedded replica config.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-31", type: "module", dependencies: { "@libsql/client": "^0.14.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(libsql) {",
        "  return libsql.createClient({",
        '    url: "file:replica.db",',
        '    syncUrl: "libsql://demo.turso.io",',
        "    sync_interval: 60,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async createClient(cfg) {
            if ("sync_interval" in cfg || typeof cfg.syncInterval !== "number") {
              const err = new Error("LibsqlError: Unknown config key sync_interval in createClient; use syncInterval");
              err.status = 400;
              throw err;
            }
            return { ok: true, syncInterval: cfg.syncInterval };
          },
        };
      }
    `),
  },

  // =========================================================================
  // add_header (32..34) — Tier 1 (K = 3)
  // =========================================================================

  // 32. add_header — Upstash QStash v2 web room (Upstash-Retries integer header required by strict publish policy)
  {
    id: "32-upstash-qstash-v2-retries-header",
    company: "Upstash",
    sdk: "qstash-api",
    title: "Add required upstash-retries header on POST /v2/publish",
    room: "web:upstash.com/docs/qstash/api/publish",
    docUrl: "https://upstash.com/docs/qstash/api/publish",
    sourceRef: "/docs/qstash/api/publish",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.7.0",
    errorMessage: "400 qstash_invalid_header: POST /v2/publish requires explicit upstash-retries header",
    staleDocsContext: [
      "// QStash v1 Publish REST Example:",
      'fetch("https://qstash.upstash.io/v2/publish", { method: "POST", headers: { "content-type": "application/json" } })',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /v2/publish", header: "upstash-retries", value_kind: "integer" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `POST /v2/publish` in src/app.mjs to include the required QStash retry count header.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-32", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(http) {",
        '  return http.request("POST", "/v2/publish", {',
        "    headers: {",
        '      "content-type": "application/json",',
        "    },",
        '    body: { destination: "https://api.acme.dev/webhook" },',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
            if (method !== "POST" || path !== "/v2/publish" || !/^[0-9]+$/.test(String(headers["upstash-retries"] || ""))) {
              const err = new Error("400 qstash_invalid_header: POST /v2/publish requires explicit upstash-retries header");
              err.status = 400;
              throw err;
            }
            return { ok: true, retries: Number(headers["upstash-retries"]) };
          },
        };
      }
    `),
  },

  // 33. add_header — Resend v4 batch endpoint requires Idempotency-Key uuid header
  {
    id: "33-resend-batch-idempotency-header",
    company: "Resend",
    sdk: "resend",
    title: "Add required idempotency-key UUID header on POST /emails/batch",
    room: "pkg:npm/resend",
    docUrl: "https://resend.com/docs/api-reference/emails/send-batch-emails",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.1.2",
    errorMessage: "400 missing_required_header: POST /emails/batch requires idempotency-key UUID header",
    staleDocsContext: [
      "// Stale Resend Batch REST snippet (without idempotency header):",
      'http.request("POST", "/emails/batch", { headers: { "content-type": "application/json" }, body: items });',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /emails/batch", header: "idempotency-key", value_kind: "uuid" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix `POST /emails/batch` in src/app.mjs so Resend batch sending satisfies required request headers.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-33", type: "module", dependencies: { resend: "^4.1.2" } }, null, 2),
      "src/app.mjs": [
        "export async function run(http) {",
        '  return http.request("POST", "/emails/batch", {',
        "    headers: {",
        '      "content-type": "application/json",',
        "    },",
        '    body: [{ from: "a@acme.dev", to: "b@acme.dev", subject: "Hi" }],',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
            if (method !== "POST" || path !== "/emails/batch" || !headers["idempotency-key"]) {
              const err = new Error("400 missing_required_header: POST /emails/batch requires idempotency-key UUID header");
              err.status = 400;
              throw err;
            }
            return { ok: true, idempotencyKey: headers["idempotency-key"] };
          },
        };
      }
    `),
  },

  // 34. add_header — Better Auth v1.2 strict JSON content-type check on POST /api/auth/sign-in/email
  {
    id: "34-better-auth-json-content-type-header",
    company: "Better Auth",
    sdk: "better-auth",
    title: "Require content-type application/json header on POST /api/auth/sign-in/email",
    room: "pkg:npm/better-auth",
    docUrl: "https://www.better-auth.com/docs/basic-usage",
    versionRange: ">=1.2.0 <2.0.0",
    exactVersion: "1.2.5",
    errorMessage: "415 unsupported_media_type: POST /api/auth/sign-in/email requires content-type application/json",
    staleDocsContext: [
      "// Early Better Auth fetch example omitting explicit content-type:",
      'http.request("POST", "/api/auth/sign-in/email", { headers: { accept: "application/json" }, body })',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /api/auth/sign-in/email", header: "content-type", value_kind: "content_type_json" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix `POST /api/auth/sign-in/email` in src/app.mjs for Better Auth 1.2 strict JSON request header validation.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-34", type: "module", dependencies: { "better-auth": "^1.2.5" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(http) {",
        '  return http.request("POST", "/api/auth/sign-in/email", {',
        "    headers: {",
        '      accept: "application/json",',
        "    },",
        '    body: { email: "dev@acme.dev", rememberMe: true },',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
            if (method !== "POST" || path !== "/api/auth/sign-in/email" || headers["content-type"] !== "application/json") {
              const err = new Error("415 unsupported_media_type: POST /api/auth/sign-in/email requires content-type application/json");
              err.status = 415;
              throw err;
            }
            return { ok: true };
          },
        };
      }
    `),
  },

  // =========================================================================
  // rename_import (35..39) — Tier 1 (K = 3)
  // =========================================================================

  // 35. rename_import — tRPC v11 (createTRPCProxyClient -> createTRPCClient)
  {
    id: "35-trpc-v11-create-trpc-client-rename",
    company: "tRPC",
    sdk: "@trpc/client",
    title: "Rename createTRPCProxyClient to createTRPCClient in @trpc/client v11",
    room: "pkg:npm/@trpc/client",
    docUrl: "https://trpc.io/docs/migrate-from-v10-to-v11",
    versionRange: ">=11.0.0 <12.0.0",
    exactVersion: "11.0.0",
    errorMessage:
      "SyntaxError: The requested module '@trpc/client' does not provide an export named 'createTRPCProxyClient'",
    staleDocsContext: [
      "// tRPC v10 Vanilla Client Docs:",
      'import { createTRPCProxyClient } from "@trpc/client";',
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "@trpc/client", from: "createTRPCProxyClient", to: "createTRPCClient" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate src/app.mjs to `@trpc/client` v11 where `createTRPCProxyClient` was renamed.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-35", type: "module", dependencies: { "@trpc/client": "^11.0.0" } },
        null,
        2,
      ),
      "node_modules/@trpc/client/package.json": JSON.stringify({
        name: "@trpc/client",
        version: "11.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/@trpc/client/index.mjs": [
        "export function createTRPCClient(opts) {",
        "  return { ok: Array.isArray(opts && opts.links), client: 'trpc-v11' };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { createTRPCProxyClient } from "@trpc/client";',
        "export async function run() {",
        "  return createTRPCProxyClient({ links: [] });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 36. rename_import — Next.js 15/16 (unstable_after -> after in next/server)
  {
    id: "36-nextjs-15-unstable-after-to-after",
    company: "Vercel",
    sdk: "next",
    title: "Rename unstable_after import to after from next/server",
    room: "pkg:npm/next",
    docUrl: "https://nextjs.org/docs/app/api-reference/functions/after",
    versionRange: ">=15.1.0 <17.0.0",
    exactVersion: "15.2.0",
    errorMessage: "SyntaxError: The requested module 'next/server' does not provide an export named 'unstable_after'",
    staleDocsContext: [
      "// Next.js 15.0 RC Docs:",
      'import { unstable_after } from "next/server";',
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "next/server", from: "unstable_after", to: "after" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Update `next/server` post-response scheduling import in src/app.mjs for Next.js 15.2+.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-36", type: "module", dependencies: { next: "^15.2.0" } }, null, 2),
      "node_modules/next/package.json": JSON.stringify({
        name: "next",
        version: "15.2.0",
        type: "module",
        exports: { "./server": "./server.mjs" },
      }),
      "node_modules/next/server.mjs": [
        "export function after(fn) {",
        "  return { ok: typeof fn === 'function', scheduled: true };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { unstable_after } from "next/server";',
        "export async function run() {",
        "  return unstable_after(() => {});",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 37. rename_import — Pydantic v2 (validator -> field_validator)
  {
    id: "37-pydantic-v2-validator-to-field-validator",
    company: "Pydantic",
    sdk: "pydantic",
    title: "Rename legacy validator import to field_validator from pydantic",
    room: "pkg:pypi/pydantic",
    docUrl: "https://docs.pydantic.dev/latest/migration/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.10.3",
    errorMessage: "PydanticDeprecatedSince20: pydantic.validator was removed; import field_validator from pydantic",
    staleDocsContext: [
      "# Pydantic Validators Docs (v1 cached):",
      "from pydantic import BaseModel, validator",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "pydantic", from: "validator", to: "field_validator" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate the field decorator import in `src/app.py` for Pydantic v2 strict mode.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-37"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["pydantic>=2.10.3"]',
      ].join("\n"),
      "src/app.py": [
        "from pydantic import BaseModel, validator",
        "",
        "class UserSignup(BaseModel):",
        "    handle: str",
        "",
        '    @validator("handle")',
        "    @classmethod",
        "    def clean_handle(cls, v: str) -> str:",
        "        return v.strip().lower()",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bvalidator\\b/.test(text)) {
        fail("Traceback (most recent call last):\\n  File \\"src/app.py\\", line 1, in <module>\\nPydanticDeprecatedSince20: pydantic.validator was removed; import field_validator from pydantic", 1);
      }
      if (!/from\\s+pydantic\\s+import\\s+BaseModel,\\s*field_validator/.test(text) || !/@field_validator\\(/.test(text)) {
        fail("ImportError: field_validator not properly applied", 2);
      }
      `,
    ),
  },

  // 38. rename_import — Drizzle ORM (getColumns -> getTableColumns)
  {
    id: "38-drizzle-orm-get-table-columns-import",
    company: "Drizzle",
    sdk: "drizzle-orm",
    title: "Rename getColumns import to getTableColumns from drizzle-orm",
    room: "pkg:npm/drizzle-orm",
    docUrl: "https://orm.drizzle.team/docs/goodies",
    versionRange: ">=0.36.0 <1.0.0",
    exactVersion: "0.39.0",
    errorMessage: "SyntaxError: The requested module 'drizzle-orm' does not provide an export named 'getColumns'",
    staleDocsContext: [
      "// Early Drizzle ORM table introspection snippet:",
      'import { getColumns } from "drizzle-orm";',
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "drizzle-orm", from: "getColumns", to: "getTableColumns" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Fix the Drizzle ORM column helper named import in src/app.mjs for `drizzle-orm` 0.39.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-38", type: "module", dependencies: { "drizzle-orm": "^0.39.0" } },
        null,
        2,
      ),
      "node_modules/drizzle-orm/package.json": JSON.stringify({
        name: "drizzle-orm",
        version: "0.39.0",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/drizzle-orm/index.mjs": [
        "export function getTableColumns(tbl) {",
        "  return { ok: Boolean(tbl), columns: Object.keys(tbl) };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { getColumns } from "drizzle-orm";',
        "export async function run() {",
        "  return getColumns({ id: 'uuid', email: 'text' });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 39. rename_import — LiteLLM Python (async_completion -> acompletion)
  {
    id: "39-litellm-acompletion-import-rename",
    company: "BerriAI",
    sdk: "litellm",
    title: "Rename async_completion import to acompletion from litellm",
    room: "pkg:pypi/litellm",
    docUrl: "https://docs.litellm.ai/docs/completion/input",
    versionRange: ">=1.55.0 <2.0.0",
    exactVersion: "1.60.0",
    errorMessage: "ImportError: cannot import name 'async_completion' from 'litellm'; use 'acompletion'",
    staleDocsContext: [
      "# Legacy LiteLLM Async Snippet:",
      "from litellm import async_completion",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "litellm", from: "async_completion", to: "acompletion" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Fix the async completion import in `src/app.py` for `litellm` 1.60.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-39"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["litellm>=1.60.0"]',
      ].join("\n"),
      "src/app.py": [
        "from litellm import async_completion",
        "",
        "async def generate(prompt: str):",
        '    return await async_completion(model="gpt-4o-mini", messages=[{"role": "user", "content": prompt}])',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\basync_completion\\b/.test(text)) {
        fail("Traceback (most recent call last):\\n  File \\"src/app.py\\", line 1, in <module>\\nImportError: cannot import name 'async_completion' from 'litellm'; use 'acompletion'", 1);
      }
      if (!/from\\s+litellm\\s+import\\s+acompletion/.test(text) || !/await\\s+acompletion\\(/.test(text)) {
        fail("ImportError: acompletion not called in generate()", 2);
      }
      `,
    ),
  },

  // =========================================================================
  // move_import (40..43) — Tier 1 (K = 3)
  // =========================================================================

  // 40. move_import — React 19 (useActionState moved from react-dom to react)
  {
    id: "40-react-19-use-action-state-move",
    company: "Meta",
    sdk: "react",
    title: "Move useActionState import from react-dom to react in React 19",
    room: "pkg:npm/react",
    docUrl: "https://react.dev/blog/2024/12/05/react-19-upgrade-guide",
    versionRange: ">=19.0.0 <20.0.0",
    exactVersion: "19.0.0",
    errorMessage: "SyntaxError: The requested module 'react-dom' does not provide an export named 'useActionState'",
    staleDocsContext: [
      "// React Canary / Next 14 Forms Docs:",
      'import { useActionState } from "react-dom";',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "useActionState", from_module: "react-dom", to_module: "react" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate `useActionState` import in src/app.mjs for React 19 stable.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-40", type: "module", dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" } },
        null,
        2,
      ),
      "node_modules/react-dom/package.json": JSON.stringify({
        name: "react-dom",
        version: "19.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/react-dom/index.mjs": "export function createPortal() { return null; }\n",
      "node_modules/react/package.json": JSON.stringify({
        name: "react",
        version: "19.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/react/index.mjs": [
        "export function useActionState(action, initial) {",
        "  return { ok: typeof action === 'function', state: initial };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { useActionState } from "react-dom";',
        "export async function run() {",
        "  return useActionState(async (s) => s + 1, 0);",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 41. move_import — Tailwind CSS v4 (PostCSS plugin moved from tailwindcss to @tailwindcss/postcss)
  {
    id: "41-tailwindcss-v4-postcss-plugin-move",
    company: "Tailwind Labs",
    sdk: "@tailwindcss/postcss",
    title: "Move tailwindcssPostcss import from tailwindcss to @tailwindcss/postcss in v4",
    room: "pkg:npm/@tailwindcss/postcss",
    docUrl: "https://tailwindcss.com/docs/upgrade-guide",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.0.0",
    errorMessage:
      "SyntaxError: The requested module 'tailwindcss' does not provide an export named 'tailwindcssPostcss'",
    staleDocsContext: [
      "// Tailwind CSS v3 PostCSS Setup:",
      'import { tailwindcssPostcss } from "tailwindcss";',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "tailwindcssPostcss", from_module: "tailwindcss", to_module: "@tailwindcss/postcss" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Update the PostCSS plugin import in src/app.mjs for Tailwind CSS v4.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-41",
          type: "module",
          dependencies: { tailwindcss: "^4.0.0", "@tailwindcss/postcss": "^4.0.0" },
        },
        null,
        2,
      ),
      "node_modules/tailwindcss/package.json": JSON.stringify({
        name: "tailwindcss",
        version: "4.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/tailwindcss/index.mjs": "export const version = '4.0.0';\n",
      "node_modules/@tailwindcss/postcss/package.json": JSON.stringify({
        name: "@tailwindcss/postcss",
        version: "4.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/@tailwindcss/postcss/index.mjs": [
        "export function tailwindcssPostcss(opts = {}) {",
        "  return { ok: true, postcssPlugin: '@tailwindcss/postcss', opts };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { tailwindcssPostcss } from "tailwindcss";',
        "export async function run() {",
        "  return tailwindcssPostcss({ optimize: true });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 42. move_import — Hono v4 (toSSG moved from hono/helper to hono/ssg)
  {
    id: "42-hono-v4-tossg-import-move",
    company: "Hono",
    sdk: "hono",
    title: "Move toSSG import from hono/helper to hono/ssg in Hono v4",
    room: "pkg:npm/hono",
    docUrl: "https://hono.dev/docs/helpers/ssg",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.6.14",
    errorMessage: "SyntaxError: The requested module 'hono/helper' does not provide an export named 'toSSG'",
    staleDocsContext: [
      "// Pre-v4 Hono SSG Helper Draft:",
      'import { toSSG } from "hono/helper";',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "toSSG", from_module: "hono/helper", to_module: "hono/ssg" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Fix the `toSSG` import specifier in src/app.mjs for `hono` v4.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-42", type: "module", dependencies: { hono: "^4.6.14" } }, null, 2),
      "node_modules/hono/package.json": JSON.stringify({
        name: "hono",
        version: "4.6.14",
        type: "module",
        exports: { "./helper": "./helper.mjs", "./ssg": "./ssg.mjs" },
      }),
      "node_modules/hono/helper.mjs": "export const __deprecated = true;\n",
      "node_modules/hono/ssg.mjs": [
        "export function toSSG(app) {",
        "  return { ok: Boolean(app), generated: true };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { toSSG } from "hono/helper";',
        "export async function run() {",
        "  return toSSG({ routes: ['/'] });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 43. move_import — Google GenAI Python SDK (Client moved from google.generativeai to google.genai)
  {
    id: "43-google-genai-python-module-move",
    company: "Google",
    sdk: "google-genai",
    title: "Move Client import from google.generativeai to google.genai",
    room: "pkg:pypi/google-genai",
    docUrl: "https://ai.google.dev/gemini-api/docs/migrate",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.2.0",
    errorMessage: "ImportError: cannot import name 'Client' from 'google.generativeai'; import from 'google.genai'",
    staleDocsContext: [
      "# Legacy Gemini Python Quickstart:",
      "from google.generativeai import Client",
    ].join("\n"),
    kind: "move_import",
    fix: { name: "Client", from_module: "google.generativeai", to_module: "google.genai" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate `src/app.py` from the deprecated `google.generativeai` package to the current Google Python SDK module.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-43"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["google-genai>=1.2.0"]',
      ].join("\n"),
      "src/app.py": [
        "from google.generativeai import Client",
        "",
        "def make_gemini():",
        "    return Client()",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/from\\s+google\\.generativeai\\s+import/.test(text)) {
        fail("Traceback (most recent call last):\\n  File \\"src/app.py\\", line 1, in <module>\\nImportError: cannot import name 'Client' from 'google.generativeai'; import from 'google.genai'", 1);
      }
      if (!/from\\s+google\\.genai\\s+import\\s+Client/.test(text)) {
        fail("ImportError: Client must be imported from google.genai", 2);
      }
      `,
    ),
  },

  // =========================================================================
  // rename_symbol (44..48) — Tier 1 (K = 3)
  // =========================================================================

  // 44. rename_symbol — Zod v4 (z.nativeEnum -> z.enum)
  {
    id: "44-zod-v4-native-enum-to-enum",
    company: "Zod",
    sdk: "zod",
    title: "Rename deprecated z.nativeEnum to z.enum in Zod v4",
    room: "pkg:npm/zod",
    docUrl: "https://zod.dev/v4/changelog",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.0.0",
    errorMessage: "TypeError: z.nativeEnum is not a function",
    staleDocsContext: [
      "// Zod v3 Native Enums Guide:",
      "const RoleSchema = z.nativeEnum(Role);",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "z.nativeEnum", to: "z.enum" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate `z.nativeEnum` in src/app.mjs to the current Zod v4 schema builder API.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-44", type: "module", dependencies: { zod: "^4.0.0" } }, null, 2),
      "src/app.mjs": [
        "const Role = Object.freeze({ Admin: 'admin', Member: 'member' });",
        "export async function run(z) {",
        "  return z.nativeEnum(Role);",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          enum(values) {
            return { ok: Boolean(values && values.Admin === "admin"), schema: "zod-v4-enum" };
          },
        };
      }
    `),
  },

  // 45. rename_symbol — Axum 0.8 Rust (axum::Server -> axum::serve)
  {
    id: "45-axum-08-server-to-serve",
    company: "Tokio",
    sdk: "axum",
    title: "Replace removed axum::Server with axum::serve in Axum 0.8",
    room: "pkg:crates/axum",
    docUrl: "https://docs.rs/axum/latest/axum/fn.serve.html",
    versionRange: ">=0.8.0 <0.9.0",
    exactVersion: "0.8.1",
    errorMessage: "error[E0433]: failed to resolve: could not find `Server` in `axum`; use `axum::serve`",
    staleDocsContext: [
      "// Legacy Axum 0.6 Quickstart:",
      "axum::Server::bind(&addr).serve(app.into_make_service()).await.unwrap();",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "axum::Server", to: "axum::serve" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Update `src/main.rs` for `axum` 0.8 where `axum::Server` was removed after hyper 1.0 migration.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-45"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'axum = "0.8.1"',
        'tokio = "1.42.0"',
      ].join("\n"),
      "src/main.rs": [
        "use axum::Router;",
        "",
        "pub async fn boot(listener: tokio::net::TcpListener, app: Router) {",
        "    axum::Server(listener, app).await.unwrap();",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/axum::Server\\b/.test(text)) {
        fail("error[E0433]: failed to resolve: could not find \`Server\` in \`axum\`; use \`axum::serve\`", 1);
      }
      if (!/axum::serve\\(listener,\\s*app\\)/.test(text)) {
        fail("error[E0425]: expected axum::serve(listener, app)", 2);
      }
      `,
    ),
  },

  // 46. rename_symbol — Clap v4 Rust (StructOpt::from_args -> Parser::parse)
  {
    id: "46-clap-v4-from-args-to-parse",
    company: "Clap",
    sdk: "clap",
    title: "Migrate StructOpt::from_args to Parser::parse in Clap v4",
    room: "pkg:crates/clap",
    docUrl: "https://docs.rs/clap/latest/clap/_derive/_tutorial/index.html",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.5.23",
    errorMessage: "error[E0433]: failed to resolve: use of undeclared type `StructOpt`; use `Parser::parse` in clap v4",
    staleDocsContext: [
      "// Legacy StructOpt / Clap Derive Tutorial:",
      "let args = StructOpt::from_args();",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "StructOpt::from_args", to: "Parser::parse" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Fix `src/main.rs` for `clap` v4 derive entrypoint.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-46"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'clap = { version = "4.5.23", features = ["derive"] }',
      ].join("\n"),
      "src/main.rs": [
        "use clap::Parser;",
        "",
        "#[derive(Parser)]",
        "struct Cli { verbose: bool }",
        "",
        "fn main() {",
        "    let _cli: Cli = StructOpt::from_args();",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/StructOpt::from_args/.test(text)) {
        fail("error[E0433]: failed to resolve: use of undeclared type \`StructOpt\`; use \`Parser::parse\` in clap v4", 1);
      }
      if (!/Parser::parse\\(\\)/.test(text)) {
        fail("error[E0599]: expected Parser::parse()", 2);
      }
      `,
    ),
  },

  // 47. rename_symbol — Next.js CLI 15/16 (--turbo -> --turbopack)
  {
    id: "47-next-cli-turbo-to-turbopack-flag",
    company: "Vercel",
    sdk: "next-cli",
    title: "Rename --turbo CLI flag to --turbopack in Next.js 15/16 CLI",
    room: "cli:next",
    docUrl: "https://nextjs.org/docs/app/api-reference/cli/next",
    versionRange: ">=15.2.0 <17.0.0",
    exactVersion: "15.2.0",
    errorMessage: "Error: Unknown or removed Next.js CLI flag --turbo; use --turbopack",
    staleDocsContext: [
      "# Next.js 13/14 Dev CLI Docs:",
      "next dev --turbo",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "--turbo", to: "--turbopack" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update the `next dev` CLI flag in src/app.mjs to the canonical Next.js 15.2+ Turbopack flag.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-47", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(cli) {",
        '  return cli.exec(["dev", "--turbo"]);',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async exec(args) {
            if (!Array.isArray(args) || args.includes("--turbo") || !args.includes("--turbopack")) {
              const err = new Error("Error: Unknown or removed Next.js CLI flag --turbo; use --turbopack");
              err.status = 400;
              throw err;
            }
            return { ok: true, bundler: "turbopack" };
          },
        };
      }
    `),
  },

  // 48. rename_symbol — Convex v1.17+ (ctx.storage.getMetadata -> ctx.db.system.get)
  {
    id: "48-convex-storage-metadata-to-system-db",
    company: "Convex",
    sdk: "convex",
    title: "Replace removed ctx.storage.getMetadata with ctx.db.system.get in Convex",
    room: "pkg:npm/convex",
    docUrl: "https://docs.convex.dev/file-storage/file-metadata",
    versionRange: ">=1.17.0 <2.0.0",
    exactVersion: "1.18.0",
    errorMessage: "TypeError: ctx.storage.getMetadata is not a function",
    staleDocsContext: [
      "// Deprecated Convex File Metadata Docs:",
      "const meta = await ctx.storage.getMetadata(storageId);",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "ctx.storage.getMetadata", to: "ctx.db.system.get" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate file metadata lookup in src/app.mjs where `ctx.storage.getMetadata` was removed in Convex.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-48", type: "module", dependencies: { convex: "^1.18.0" } }, null, 2),
      "src/app.mjs": [
        "export async function run(ctx) {",
        '  return ctx.storage.getMetadata("kg24abc");',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          storage: {},
          db: {
            system: {
              async get(id) {
                return { ok: id === "kg24abc", sha256: "deadbeef" };
              },
            },
          },
        };
      }
    `),
  },

  // =========================================================================
  // change_default (49..52) — Tier 2 (K = 5)
  // =========================================================================

  // 49. change_default — Next.js 15 fetch caching default changed from force-cache to no-store
  {
    id: "49-nextjs-15-fetch-cache-default",
    company: "Vercel",
    sdk: "next",
    title: "Explicitly pass cache='force-cache' on fetch in Next.js 15 after no-store default flip",
    room: "web:nextjs.org/docs/app/api-reference/functions/fetch",
    docUrl: "https://nextjs.org/docs/app/api-reference/functions/fetch",
    sourceRef: "/docs/app/api-reference/functions/fetch",
    versionRange: ">=15.0.0 <17.0.0",
    exactVersion: "15.2.0",
    errorMessage: "NextStaticGenError: fetch() in Next.js 15 defaults to no-store; specify cache: force-cache for static route",
    staleDocsContext: [
      "// Next.js 14 App Router Caching Docs:",
      "// By default, Next.js automatically caches the returned values of fetch:",
      'const res = await fetch("https://api.example.com/posts", { headers: {} });',
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "fetch", option: "cache", value: "force-cache" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix static route `fetch` options in src/app.mjs for Next.js 15 where `fetch` no longer caches by default.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-49", type: "module", dependencies: { next: "^15.2.0" } }, null, 2),
      "src/app.mjs": [
        "export async function run(runtime) {",
        '  return runtime.fetch({ url: "https://cms.acme.dev/posts" });',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async fetch(opts) {
            if (!opts || opts.cache !== "force-cache") {
              const err = new Error("NextStaticGenError: fetch() in Next.js 15 defaults to no-store; specify cache: force-cache for static route");
              err.status = 400;
              throw err;
            }
            return { ok: true, cache: opts.cache };
          },
        };
      }
    `),
  },

  // 50. change_default — @neondatabase/serverless v1.0 (neon fullResults explicit option)
  {
    id: "50-neon-serverless-v1-full-results-default",
    company: "Neon",
    sdk: "@neondatabase/serverless",
    title: "Explicitly set fullResults=true in @neondatabase/serverless v1 neon() config",
    room: "pkg:npm/@neondatabase/serverless",
    docUrl: "https://neon.tech/docs/serverless/serverless-driver",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.0.0",
    errorMessage: "NeonDbError: neon() returns row array by default in v1.0; set fullResults: true when reading .rows",
    staleDocsContext: [
      "// Stale PG-to-Neon migration snippet:",
      "const sql = neon(process.env.DATABASE_URL, { fetchOptions: {} });",
      "const { rows } = await sql('SELECT 1');",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "neon", option: "fullResults", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `neon({...})` options in src/app.mjs so `result.rows` metadata is returned in `@neondatabase/serverless` v1.0.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-50", type: "module", dependencies: { "@neondatabase/serverless": "^1.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(driver) {",
        '  const sql = driver.neon({ connectionUrl: "postgres://db.neon.tech/app" });',
        '  const res = await sql("SELECT 1 AS ok");',
        "  return { ok: Array.isArray(res.rows) };",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          neon(opts) {
            if (!opts || opts.fullResults !== true) {
              const err = new Error("NeonDbError: neon() returns row array by default in v1.0; set fullResults: true when reading .rows");
              err.status = 400;
              throw err;
            }
            return async () => ({ rows: [{ ok: 1 }], rowCount: 1 });
          },
        };
      }
    `),
  },

  // 51. change_default — Vite 6 CLI preview strictPort default behavior
  {
    id: "51-vite-6-preview-strict-port-default",
    company: "Vite",
    sdk: "vite-cli",
    title: "Explicitly pass strictPort=true to vite.preview in Vite 6 CI healthchecks",
    room: "cli:vite",
    docUrl: "https://vite.dev/guide/migration",
    versionRange: ">=6.0.0 <7.0.0",
    exactVersion: "6.0.5",
    errorMessage: "VitePreviewError: vite.preview port fallback disabled in CI; set strictPort: true explicitly",
    staleDocsContext: [
      "// Vite Preview Programmatic Docs:",
      "const previewServer = await preview({ preview: { port: 4173 } });",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "vite.preview", option: "strictPort", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `vite.preview` options in src/app.mjs so Vite 6 CI port-binding defaults pass validation.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-51", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(vite) {",
        "  return vite.preview({ port: 4173 });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async preview(opts) {
            if (!opts || opts.strictPort !== true) {
              const err = new Error("VitePreviewError: vite.preview port fallback disabled in CI; set strictPort: true explicitly");
              err.status = 400;
              throw err;
            }
            return { ok: true, port: opts.port, strictPort: true };
          },
        };
      }
    `),
  },

  // 52. change_default — Rust reqwest 0.12 (ClientBuilder::new https_only=true policy)
  {
    id: "52-reqwest-012-https-only-builder-default",
    company: "Sean McArthur",
    sdk: "reqwest",
    title: "Set https_only(true) explicitly on reqwest::ClientBuilder in reqwest 0.12",
    room: "pkg:crates/reqwest",
    docUrl: "https://docs.rs/reqwest/latest/reqwest/struct.ClientBuilder.html",
    versionRange: ">=0.12.0 <0.13.0",
    exactVersion: "0.12.9",
    errorMessage: "ReqwestPolicyError: reqwest 0.12 ClientBuilder defaults https_only to false; call .https_only(true)",
    staleDocsContext: [
      "// reqwest ClientBuilder snippet:",
      "let client = reqwest::ClientBuilder::new().user_agent(\"app/1.0\").build()?;",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "ClientBuilder::new", option: "https_only", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `reqwest::ClientBuilder::new()` in `src/main.rs` so reqwest 0.12 transport security checks pass.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-52"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'reqwest = "0.12.9"',
      ].join("\n"),
      "src/main.rs": [
        "pub fn build_client() -> Result<reqwest::Client, reqwest::Error> {",
        '    reqwest::ClientBuilder::new().user_agent("cm-bench/1.0").build()',
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (!/\\.https_only\\(true\\)/.test(text)) {
        fail("ReqwestPolicyError: reqwest 0.12 ClientBuilder defaults https_only to false; call .https_only(true)", 2);
      }
      `,
    ),
  },

  // =========================================================================
  // min_version (53..56) — Tier 2 (K = 5)
  // =========================================================================

  // 53. min_version — Vite 6 requires runtime Node >= 20.19
  {
    id: "53-vite-6-node-20-19-min-runtime",
    company: "Vite",
    sdk: "vite",
    title: "Bump engines.node to >=20.19 for Vite 6",
    room: "pkg:npm/vite",
    docUrl: "https://vite.dev/guide/migration",
    versionRange: ">=6.0.0 <7.0.0",
    exactVersion: "6.0.5",
    errorMessage: "ERR_UNSUPPORTED_NODE_VERSION: vite@6.0.5 dropped Node 18 and requires node >= 20.19",
    staleDocsContext: [
      "// Vite 5 Compatibility Note:",
      "// Vite requires Node.js version 18+.",
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "node", version: "20.19" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `engines.node` in `package.json` to satisfy Vite 6 minimum Node.js runtime requirements.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-53",
          type: "module",
          engines: { node: ">=18.0.0" },
          devDependencies: { vite: "^6.0.5" },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "package.json",
      `
      const pkg = JSON.parse(text);
      const spec = pkg?.engines?.node ?? "0.0.0";
      if (!gteSemver(spec, "20.19.0")) {
        fail("ERR_UNSUPPORTED_NODE_VERSION: vite@6.0.5 dropped Node 18 and requires node >= 20.19", 2);
      }
      `,
    ),
  },

  // 54. min_version — @upstash/qstash flowControl API requires @upstash/qstash >= 2.7.0
  {
    id: "54-upstash-qstash-v27-min-dep",
    company: "Upstash",
    sdk: "@upstash/qstash",
    title: "Upgrade @upstash/qstash dependency to >=2.7.0 for flowControl support",
    room: "pkg:npm/@upstash/qstash",
    docUrl: "https://upstash.com/docs/qstash/features/flowcontrol",
    versionRange: ">=2.7.0 <3.0.0",
    exactVersion: "2.7.0",
    errorMessage: "ERR_QSTASH_SDK_VERSION: flowControl requires @upstash/qstash >= 2.7.0",
    staleDocsContext: [
      "// Stale package.json template:",
      '"dependencies": { "@upstash/qstash": "^2.1.0" }',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "@upstash/qstash", version: "2.7.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Bump `@upstash/qstash` in `package.json` to the minimum version supporting `flowControl`.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-54",
          type: "module",
          dependencies: { "@upstash/qstash": "^2.1.0" },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "package.json",
      `
      const pkg = JSON.parse(text);
      const ver = pkg?.dependencies?.["@upstash/qstash"] ?? "0.0.0";
      if (!gteSemver(ver, "2.7.0")) {
        fail("ERR_QSTASH_SDK_VERSION: flowControl requires @upstash/qstash >= 2.7.0", 2);
      }
      `,
    ),
  },

  // 55. min_version — Astral uv workspace resolution requires Python >= 3.11
  {
    id: "55-uv-python-311-min-runtime",
    company: "Astral",
    sdk: "uv",
    title: "Bump requires-python to >=3.11 in pyproject.toml for uv workspace lock",
    room: "cli:uv",
    docUrl: "https://docs.astral.sh/uv/concepts/projects/config/",
    versionRange: ">=0.5.0 <1.0.0",
    exactVersion: "0.5.14",
    errorMessage: "uv::resolver::IncompatiblePython: workspace members require python >= 3.11 in pyproject.toml",
    staleDocsContext: [
      "# Legacy pyproject.toml template:",
      'requires-python = ">=3.8"',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "python", version: "3.11" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `requires-python` in `pyproject.toml` so `uv lock` satisfies the current Python runtime floor.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-55"',
        'version = "0.1.0"',
        'requires-python = ">=3.8"',
        'dependencies = ["fastapi>=0.115.0"]',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "pyproject.toml",
      `
      const m = /requires-python\\s*=\\s*"([^"]+)"/.exec(text);
      const spec = m ? m[1] : "0.0.0";
      if (!gteSemver(spec, "3.11.0")) {
        fail("uv::resolver::IncompatiblePython: workspace members require python >= 3.11 in pyproject.toml", 2);
      }
      `,
    ),
  },

  // 56. min_version — Rust axum {id} path syntax requires axum >= 0.8.0 in Cargo.toml
  {
    id: "56-axum-08-min-dependency",
    company: "Tokio",
    sdk: "axum",
    title: "Upgrade axum crate dependency to >=0.8.0 in Cargo.toml for {id} route syntax",
    room: "pkg:crates/axum",
    docUrl: "https://docs.rs/axum/latest/axum/struct.Router.html",
    versionRange: ">=0.8.0 <0.9.0",
    exactVersion: "0.8.1",
    errorMessage: "panicked at 'Path segments must not start with `{` in axum 0.7; upgrade axum >= 0.8.0'",
    staleDocsContext: [
      "# Cargo.toml with Axum 0.7:",
      'axum = "0.7.5"',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "axum", version: "0.8.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Bump the `axum` crate version in `Cargo.toml` so `{id}` path parameters are supported.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-56"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'axum = "0.7.5"',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "Cargo.toml",
      `
      const m = /^\\s*axum\\s*=\\s*"([^"]+)"/m.exec(text);
      const ver = m ? m[1] : "0.0.0";
      if (!gteSemver(ver, "0.8.0")) {
        fail("panicked at 'Path segments must not start with \`{\` in axum 0.7; upgrade axum >= 0.8.0'", 2);
      }
      `,
    ),
  },

  // =========================================================================
  // config_key (57..60) — Tier 2 (K = 5)
  // =========================================================================

  // 57. config_key — Next.js 15.5/16 (experimental.typedRoutes -> typedRoutes)
  {
    id: "57-nextjs-typed-routes-top-level-key",
    company: "Vercel",
    sdk: "next",
    title: "Move experimental.typedRoutes to top-level typedRoutes in next.config.json",
    room: "web:nextjs.org/docs/app/api-reference/config/next-config-js/typed-routes",
    docUrl: "https://nextjs.org/docs/app/api-reference/config/next-config-js/typed-routes",
    sourceRef: "/docs/app/api-reference/config/next-config-js/typed-routes",
    versionRange: ">=15.5.0 <17.0.0",
    exactVersion: "15.5.0",
    errorMessage: "InvalidNextConfigError: experimental.typedRoutes moved to top-level typedRoutes in Next.js",
    staleDocsContext: [
      "// Next.js 14/15.0 Config Docs:",
      '{ "experimental": { "typedRoutes": true } }',
    ].join("\n"),
    kind: "config_key",
    fix: {
      file: "next.config.json",
      from: "experimental.typedRoutes",
      to: "typedRoutes",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `next.config.json` so Next.js 15.5+ configuration schema validation succeeds.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-57", type: "module" }, null, 2),
      "next.config.json": JSON.stringify(
        {
          reactStrictMode: true,
          experimental: {
            typedRoutes: true,
          },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "next.config.json",
      `
      const cfg = JSON.parse(text);
      const hasOld = Boolean(cfg?.experimental && "typedRoutes" in cfg.experimental);
      const hasNew = cfg?.typedRoutes === true;
      if (hasOld || !hasNew) {
        fail("InvalidNextConfigError: experimental.typedRoutes moved to top-level typedRoutes in Next.js", 2);
      }
      `,
    ),
  },

  // 58. config_key — drizzle-kit (driver -> dialect in drizzle.config.json)
  {
    id: "58-drizzle-kit-driver-to-dialect-config",
    company: "Drizzle",
    sdk: "drizzle-kit",
    title: "Rename driver to dialect in drizzle.config.json for drizzle-kit",
    room: "cli:drizzle-kit",
    docUrl: "https://orm.drizzle.team/docs/drizzle-config-file",
    versionRange: ">=0.28.0 <1.0.0",
    exactVersion: "0.30.2",
    errorMessage: "DrizzleKitConfigError: `driver` is no longer used for PostgreSQL in drizzle.config.json; specify `dialect`",
    staleDocsContext: [
      "// Drizzle Kit v0.20 Config Example:",
      '{ "schema": "./src/schema.ts", "out": "./drizzle", "driver": "postgresql" }',
    ].join("\n"),
    kind: "config_key",
    fix: { file: "drizzle.config.json", from: "driver", to: "dialect" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix `drizzle.config.json` so `drizzle-kit generate` passes v0.30 schema validation.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-58", type: "module" }, null, 2),
      "drizzle.config.json": JSON.stringify(
        {
          schema: "./src/schema.ts",
          out: "./drizzle",
          driver: "postgresql",
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "drizzle.config.json",
      `
      const cfg = JSON.parse(text);
      if ("driver" in cfg || cfg.dialect !== "postgresql") {
        fail("DrizzleKitConfigError: \`driver\` is no longer used for PostgreSQL in drizzle.config.json; specify \`dialect\`", 2);
      }
      `,
    ),
  },

  // 59. config_key — Drizzle ORM docs room (dbCredentials.connectionString -> dbCredentials.url)
  {
    id: "59-drizzle-config-connectionstring-to-url",
    company: "Drizzle",
    sdk: "drizzle-orm",
    title: "Rename dbCredentials.connectionString to dbCredentials.url in drizzle.config.json",
    room: "web:orm.drizzle.team/docs/upgrade-v1",
    docUrl: "https://orm.drizzle.team/docs/upgrade-v1",
    sourceRef: "/docs/upgrade-v1",
    versionRange: ">=0.30.0 <2.0.0",
    exactVersion: "0.39.0",
    errorMessage:
      "DrizzleKitConfigError: dbCredentials.connectionString was removed in drizzle.config.json; use dbCredentials.url",
    staleDocsContext: [
      "// Legacy Drizzle dbCredentials snippet:",
      '{ "dialect": "postgresql", "dbCredentials": { "connectionString": "postgres://localhost:5432/app" } }',
    ].join("\n"),
    kind: "config_key",
    fix: { file: "drizzle.config.json", from: "dbCredentials.connectionString", to: "dbCredentials.url" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Migrate `dbCredentials` in `drizzle.config.json` to the current Drizzle config schema.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-59", type: "module" }, null, 2),
      "drizzle.config.json": JSON.stringify(
        {
          dialect: "postgresql",
          dbCredentials: {
            connectionString: "postgres://localhost:5432/app",
          },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "drizzle.config.json",
      `
      const cfg = JSON.parse(text);
      const creds = cfg?.dbCredentials ?? {};
      if ("connectionString" in creds || typeof creds.url !== "string") {
        fail("DrizzleKitConfigError: dbCredentials.connectionString was removed in drizzle.config.json; use dbCredentials.url", 2);
      }
      `,
    ),
  },

  // 60. config_key — Astral Ruff 0.8+ (top-level extend-select -> lint.extend-select in ruff.toml)
  {
    id: "60-ruff-v08-lint-extend-select-config",
    company: "Astral",
    sdk: "ruff",
    title: "Move top-level extend-select to lint.extend-select in ruff.toml for Ruff 0.8+",
    room: "cli:ruff",
    docUrl: "https://docs.astral.sh/ruff/settings/",
    versionRange: ">=0.8.0 <1.0.0",
    exactVersion: "0.8.4",
    errorMessage: "ruff failed: top-level `extend-select` in ruff.toml was moved to `[lint] extend-select`",
    staleDocsContext: [
      "# Legacy ruff.toml example:",
      "line-length = 100",
      'extend-select = ["I", "UP"]',
    ].join("\n"),
    kind: "config_key",
    fix: { file: "ruff.toml", from: "extend-select", to: "lint.extend-select" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Migrate `ruff.toml` so Ruff 0.8+ configuration schema validation succeeds.",
    starterFiles: {
      "ruff.toml": ['line-length = 100', 'target-version = "py311"', 'extend-select = ["I", "B", "UP"]'].join("\n"),
    },
    verify: makeChildFileVerifier(
      "ruff.toml",
      `
      const lines = text.split(/\\r?\\n/);
      let inLint = false;
      let hasTopLevel = false;
      let hasUnderLint = false;
      for (const raw of lines) {
        const line = raw.trim();
        if (/^\\[(.+)\\]$/.test(line)) {
          inLint = line === "[lint]";
          continue;
        }
        if (/^extend-select\\s*=/.test(line)) {
          if (inLint) hasUnderLint = true;
          else hasTopLevel = true;
        }
      }
      if (hasTopLevel || !hasUnderLint) {
        fail("ruff failed: top-level \`extend-select\` in ruff.toml was moved to \`[lint] extend-select\`", 2);
      }
      `,
    ),
  },

  // =========================================================================
  // Tier-2 AST FixKinds (61..63) — make_async, replace_chain, move_response_field (K = 5)
  // =========================================================================

  // 61. make_async — Next.js 16 async cookies() from next/headers
  {
    id: "61-nextjs-16-async-cookies",
    company: "Vercel",
    sdk: "next",
    title: "Await asynchronous cookies() call in Next.js 16 App Router",
    room: "pkg:npm/next",
    docUrl: "https://nextjs.org/docs/app/api-reference/functions/cookies",
    versionRange: ">=15.0.0 <17.0.0",
    exactVersion: "16.0.0",
    errorMessage: "TypeError: cookies() is now asynchronous in Next.js 16 and must be awaited before calling .get()",
    staleDocsContext: [
      "// Next.js 14 App Router Cookies Docs (synchronous):",
      'import { cookies } from "next/headers";',
      'const cookieStore = cookies();',
      'const session = cookieStore.get("session");',
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "cookies", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Migrate `src/app.mjs` to Next.js 16 where calling `cookies()` from `next/headers` fails at runtime.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-61", type: "module", dependencies: { next: "^16.0.0" } },
        null,
        2,
      ),
      "node_modules/next/package.json": JSON.stringify({
        name: "next",
        version: "16.0.0",
        type: "module",
        exports: { "./headers": "./headers.mjs" },
      }),
      "node_modules/next/headers.mjs": [
        "export function cookies() {",
        "  const p = Promise.resolve({",
        "    get(name) {",
        '      return name === "session" ? { name: "session", value: "sess_v16" } : undefined;',
        "    },",
        "  });",
        '  Object.defineProperty(p, "get", {',
        "    value() {",
        '      const err = new Error("TypeError: cookies() is now asynchronous in Next.js 16 and must be awaited before calling .get()");',
        "      err.status = 400;",
        "      throw err;",
        "    },",
        "  });",
        "  return p;",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { cookies } from "next/headers";',
        "export async function run() {",
        "  const cookieStore = cookies();",
        '  const session = cookieStore.get("session");',
        '  return { ok: session?.value === "sess_v16", session };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 62. replace_chain — Zod v4 top-level z.email() replacing z.string().email()
  {
    id: "62-zod-v4-top-level-z-email",
    company: "Zod",
    sdk: "zod",
    title: "Replace z.string().email() chain with top-level z.email() in Zod v4",
    room: "pkg:npm/zod",
    docUrl: "https://zod.dev/v4/changelog",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.0.0",
    errorMessage: "ZodError: z.string().email() was removed in Zod v4 strict mode; use top-level z.email()",
    staleDocsContext: [
      "// Zod v3 String Format Validation Docs:",
      "const EmailSchema = z.string().email();",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "z.string.email", to_symbol: "z.email" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Migrate `src/app.mjs` to Zod v4 strict mode where the `z.string().email()` chain fails validation.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-62", type: "module", dependencies: { zod: "^4.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(z) {",
        "  const EmailSchema = z.string().email();",
        '  return EmailSchema.parse("ops@acme.dev");',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          string() {
            return {
              email() {
                const err = new Error("ZodError: z.string().email() was removed in Zod v4 strict mode; use top-level z.email()");
                err.status = 400;
                throw err;
              },
            };
          },
          email() {
            return {
              parse(v) {
                return { ok: typeof v === "string" && v.includes("@"), email: v };
              },
            };
          },
        };
      }
    `),
  },

  // 63. move_response_field — OpenAI Responses API output_text replacing choices[0].message.content
  {
    id: "63-openai-responses-output-text",
    company: "OpenAI",
    sdk: "openai",
    title: "Read response.output_text instead of response.choices[0].message.content on client.responses.create",
    room: "pkg:npm/openai",
    docUrl: "https://platform.openai.com/docs/guides/migrate-to-responses",
    versionRange: ">=5.0.0 <8.0.0",
    exactVersion: "6.0.0",
    errorMessage: "TypeError: response.choices is undefined on client.responses.create; read response.output_text",
    staleDocsContext: [
      "// OpenAI Chat Completions Response Extraction Pattern (legacy):",
      "const text = res.choices[0].message.content;",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "client.responses.create",
      from_path: "choices.0.message.content",
      to_path: "output_text",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix `src/app.mjs` so `client.responses.create` reads generated text from the OpenAI Responses API payload.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-63", type: "module", dependencies: { openai: "^6.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(client) {",
        "  const res = await client.responses.create({",
        '    model: "gpt-5",',
        '    input: "Summarize cluster health",',
        "  });",
        "  const text = res.choices[0].message.content;",
        '  return { ok: text === "All 3 nodes healthy", text };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          responses: {
            async create() {
              const payload = { id: "resp_01", output_text: "All 3 nodes healthy" };
              Object.defineProperty(payload, "choices", {
                get() {
                  const err = new Error("TypeError: response.choices is undefined on client.responses.create; read response.output_text");
                  err.status = 400;
                  throw err;
                },
              });
              return payload;
            },
          },
        };
      }
    `),
  },
];
