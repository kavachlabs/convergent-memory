import { evidenceFromExitCodes } from "@cm/client-core";
import type { LiftTask } from "./types";
import { makeAppVerifier, makeChildFileVerifier } from "./verifiers";

export const BATCH_A_LIFT_TASKS: readonly LiftTask[] = [
  // =========================================================================
  // Batch A (64..82) — Polyglot Tier-1 & Tier-2 Breaking-Change Tasks
  // Covers TypeScript/Node, Python (PyPI), Rust (Crates), and Go Modules
  // =========================================================================

  // 64. make_async — Next.js 16 async headers() from next/headers
  {
    id: "64-nextjs-16-async-headers",
    company: "Vercel",
    sdk: "next",
    title: "Await asynchronous headers() call from next/headers in Next.js 16",
    room: "pkg:npm/next",
    docUrl: "https://nextjs.org/docs/app/api-reference/functions/headers",
    versionRange: ">=15.0.0 <17.0.0",
    exactVersion: "16.0.0",
    errorMessage:
      "TypeError: headers() is asynchronous in Next.js 16 and must be awaited before calling .get()",
    staleDocsContext: [
      "// Next.js 14 App Router Headers Docs (synchronous):",
      'import { headers } from "next/headers";',
      "const headersList = headers();",
      'const forwardedFor = headersList.get("x-forwarded-for");',
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "headers", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      'Migrate `src/app.mjs` to Next.js 16 where calling `headers()` from `next/headers` fails before reading `x-forwarded-for`.',
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-64", type: "module", dependencies: { next: "^16.0.0" } },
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
        "export function headers() {",
        "  const p = Promise.resolve({",
        "    get(name) {",
        '      return name.toLowerCase() === "x-forwarded-for" ? "203.0.113.42" : null;',
        "    },",
        "  });",
        '  Object.defineProperty(p, "get", {',
        "    value() {",
        '      const err = new Error("TypeError: headers() is asynchronous in Next.js 16 and must be awaited before calling .get()");',
        "      err.status = 400;",
        "      throw err;",
        "    },",
        "  });",
        "  return p;",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { headers } from "next/headers";',
        "export async function run() {",
        "  const headersList = headers();",
        '  const ip = headersList.get("x-forwarded-for");',
        '  return { ok: ip === "203.0.113.42", ip };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 65. make_async — Python SQLAlchemy 2.0 AsyncSession.execute(stmt) must be awaited
  {
    id: "65-sqlalchemy-2-async-session-execute",
    company: "SQLAlchemy",
    sdk: "sqlalchemy",
    title: "Await AsyncSession.execute(stmt) before calling .scalars().all() in SQLAlchemy 2.0",
    room: "pkg:pypi/sqlalchemy",
    docUrl: "https://docs.sqlalchemy.org/en/20/orm/extensions/asyncio.html",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.0.36",
    errorMessage:
      "AttributeError: 'coroutine' object has no attribute 'scalars' on AsyncSession.execute in SQLAlchemy 2.0",
    staleDocsContext: [
      "# Synchronous SQLAlchemy Session Query Snippet:",
      "result = session.execute(select(User).where(User.active.is_(True)))",
      "users = result.scalars().all()",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "session.execute", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `load_active_users` in `src/app.py` for SQLAlchemy 2.0 where calling `session.execute(stmt)` fails before `.scalars().all()`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-65"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["sqlalchemy[asyncio]>=2.0.36"]',
      ].join("\n"),
      "src/app.py": [
        "from sqlalchemy import select",
        "",
        "async def load_active_users(session, user_model):",
        "    stmt = select(user_model).where(user_model.active.is_(True))",
        "    result = session.execute(stmt)",
        "    return result.scalars().all()",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/await\\s+session\\.execute\\s*\\(\\s*stmt\\s*\\)/.test(text)) {
        fail("AttributeError: 'coroutine' object has no attribute 'scalars' on AsyncSession.execute in SQLAlchemy 2.0", 2);
      }
      `,
    ),
  },

  // 66. make_async — Clerk Next.js v6 async auth() helper
  {
    id: "66-clerk-v6-async-auth",
    company: "Clerk",
    sdk: "@clerk/nextjs",
    title: "Await asynchronous auth() helper in @clerk/nextjs v6 before reading userId",
    room: "pkg:npm/@clerk/nextjs",
    docUrl: "https://clerk.com/docs/upgrade-guides/nextjs/v6",
    versionRange: ">=6.0.0 <7.0.0",
    exactVersion: "6.9.0",
    errorMessage:
      "TypeError: auth() in @clerk/nextjs v6 returns a Promise; await auth() before reading userId",
    staleDocsContext: [
      "// Clerk Next.js v5 App Router Server Helper (synchronous):",
      'import { auth } from "@clerk/nextjs/server";',
      "const { userId } = auth();",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "auth", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for `@clerk/nextjs` v6 where calling `auth()` from `@clerk/nextjs/server` fails when reading `userId`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-66", type: "module", dependencies: { "@clerk/nextjs": "^6.9.0" } },
        null,
        2,
      ),
      "node_modules/@clerk/nextjs/package.json": JSON.stringify({
        name: "@clerk/nextjs",
        version: "6.9.0",
        type: "module",
        exports: { "./server": "./server.mjs" },
      }),
      "node_modules/@clerk/nextjs/server.mjs": [
        "export function auth() {",
        '  const p = Promise.resolve({ userId: "usr_clerk_v6" });',
        '  Object.defineProperty(p, "userId", {',
        "    get() {",
        '      const err = new Error("TypeError: auth() in @clerk/nextjs v6 returns a Promise; await auth() before reading userId");',
        "      err.status = 400;",
        "      throw err;",
        "    },",
        "  });",
        "  return p;",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { auth } from "@clerk/nextjs/server";',
        "export async function run() {",
        "  const { userId } = auth();",
        '  return { ok: userId === "usr_clerk_v6", userId };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 67. make_async — Better Auth async client.api.getSession({ headers })
  {
    id: "67-better-auth-async-get-session",
    company: "Better Auth",
    sdk: "better-auth",
    title: "Await asynchronous client.api.getSession({ headers }) call in better-auth",
    room: "pkg:npm/better-auth",
    docUrl: "https://www.better-auth.com/docs/basic-usage",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.2.5",
    errorMessage:
      "TypeError: client.api.getSession() returns a Promise in better-auth; await client.api.getSession before reading .user",
    staleDocsContext: [
      "// Stale synchronous session lookup snippet:",
      "const session = client.api.getSession({ headers });",
      "const currentUser = session.user;",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "client.api.getSession", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/app.mjs` for `better-auth` 1.2 where `client.api.getSession({ headers })` fails when reading `session.user`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-67", type: "module", dependencies: { "better-auth": "^1.2.5" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(client) {",
        '  const headers = { cookie: "ba_sess=active" };',
        "  const session = client.api.getSession({ headers });",
        '  return { ok: session?.user?.id === "usr_ba_01", user: session.user };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          api: {
            getSession(opts) {
              const p = Promise.resolve({
                user: { id: "usr_ba_01", role: "admin" },
                hasCookie: Boolean(opts && opts.headers && opts.headers.cookie),
              });
              Object.defineProperty(p, "user", {
                get() {
                  const err = new Error("TypeError: client.api.getSession() returns a Promise in better-auth; await client.api.getSession before reading .user");
                  err.status = 400;
                  throw err;
                },
              });
              return p;
            },
          },
        };
      }
    `),
  },

  // 68. replace_chain — Zod v4 top-level z.uuid() replacing z.string().uuid()
  {
    id: "68-zod-v4-top-level-z-uuid",
    company: "Zod",
    sdk: "zod",
    title: "Replace z.string().uuid() chain with top-level z.uuid() in Zod v4",
    room: "pkg:npm/zod",
    docUrl: "https://zod.dev/v4/changelog",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.0.0",
    errorMessage:
      "ZodError: z.string().uuid() was removed in Zod v4 strict mode; use top-level z.uuid()",
    staleDocsContext: [
      "// Zod v3 String UUID Validation Docs:",
      "const IdSchema = z.string().uuid();",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "z.string.uuid", to_symbol: "z.uuid" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` to Zod v4 strict mode where the `z.string().uuid()` chain fails validation.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-68", type: "module", dependencies: { zod: "^4.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(z) {",
        "  const IdSchema = z.string().uuid();",
        '  return IdSchema.parse("550e8400-e29b-41d4-a716-446655440000");',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          string() {
            return {
              uuid() {
                const err = new Error("ZodError: z.string().uuid() was removed in Zod v4 strict mode; use top-level z.uuid()");
                err.status = 400;
                throw err;
              },
            };
          },
          uuid() {
            return {
              parse(v) {
                return { ok: typeof v === "string" && v.length === 36, id: v };
              },
            };
          },
        };
      }
    `),
  },

  // 69. replace_chain — Python Polars 1.0 df.group_by() replacing removed df.groupby()
  {
    id: "69-polars-v1-df-group-by-chain",
    company: "Polars",
    sdk: "polars",
    title: "Replace removed DataFrame.groupby() method with DataFrame.group_by() in Polars 1.0",
    room: "pkg:pypi/polars",
    docUrl: "https://docs.pola.rs/releases/upgrade/1/",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.18.0",
    errorMessage:
      "AttributeError: 'DataFrame' object has no attribute 'groupby' in Polars 1.0; use df.group_by()",
    staleDocsContext: [
      "# Pre-1.0 Polars Aggregation Guide:",
      'summary = df.groupby("region").agg(pl.col("amount").sum())',
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "df.groupby", to_symbol: "df.group_by" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      'Update `src/app.py` for Polars 1.0 where `df.groupby("region")` raises `AttributeError` on `DataFrame`.',
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-69"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["polars>=1.18.0"]',
      ].join("\n"),
      "src/app.py": [
        "import polars as pl",
        "",
        "def summarize_revenue(df: pl.DataFrame) -> pl.DataFrame:",
        '    return df.groupby("region").agg(pl.col("amount").sum())',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bdf\\.groupby\\s*\\(/.test(text)) {
        fail("AttributeError: 'DataFrame' object has no attribute 'groupby' in Polars 1.0; use df.group_by()", 2);
      }
      if (!/\\bdf\\.group_by\\s*\\(\\s*"region"\\s*\\)/.test(text)) {
        fail("ValueError: expected df.group_by(\\"region\\") in src/app.py", 2);
      }
      `,
    ),
  },

  // 70. replace_chain — Rust Tokio 1.x Builder::new_multi_thread() replacing removed Builder::new()
  {
    id: "70-tokio-runtime-new-multi-thread-chain",
    company: "Tokio",
    sdk: "tokio",
    title: "Replace removed tokio::runtime::Builder::new() with Builder::new_multi_thread() in Tokio 1.x",
    room: "pkg:crates/tokio",
    docUrl: "https://docs.rs/tokio/latest/tokio/runtime/struct.Builder.html",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.42.0",
    errorMessage:
      "error[E0599]: no function or associated item named `new` found for struct `tokio::runtime::Builder`; use `Builder::new_multi_thread`",
    staleDocsContext: [
      "// Legacy Tokio 0.2 Runtime Builder Snippet:",
      "let rt = tokio::runtime::Builder::new().enable_all().build().unwrap();",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "Builder::new", to_symbol: "Builder::new_multi_thread" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.rs` to Tokio 1.x where `tokio::runtime::Builder::new()` fails to compile with `E0599`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-70"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'tokio = { version = "1.42.0", features = ["rt-multi-thread", "macros"] }',
      ].join("\n"),
      "src/main.rs": [
        "use tokio::runtime::{Builder, Runtime};",
        "",
        "pub fn build_worker_runtime() -> Runtime {",
        "    Builder::new().enable_all().build().unwrap()",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\bBuilder::new\\s*\\(/.test(text)) {
        fail("error[E0599]: no function or associated item named \`new\` found for struct \`tokio::runtime::Builder\`; use \`Builder::new_multi_thread\`", 2);
      }
      if (!/\\bBuilder::new_multi_thread\\s*\\(\\s*\\)/.test(text)) {
        fail("error[E0599]: expected Builder::new_multi_thread() in src/main.rs", 2);
      }
      `,
    ),
  },

  // 71. replace_chain — Python Pydantic v2 payload.model_dump() replacing payload.dict()
  {
    id: "71-pydantic-v2-model-dump-chain",
    company: "Pydantic",
    sdk: "pydantic",
    title: "Replace removed BaseModel.dict() method with BaseModel.model_dump() in Pydantic v2",
    room: "pkg:pypi/pydantic",
    docUrl: "https://docs.pydantic.dev/latest/migration/#changes-to-pydanticbasemodel",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.10.4",
    errorMessage:
      "PydanticDeprecatedSince20Error: BaseModel.dict() was removed in strict Pydantic v2 mode; use payload.model_dump()",
    staleDocsContext: [
      "# Pydantic v1 Serialization Docs:",
      "data = payload.dict(exclude_none=True)",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "payload.dict", to_symbol: "payload.model_dump" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.py` to Pydantic v2 strict mode where `payload.dict(exclude_none=True)` fails serialization.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-71"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["pydantic>=2.10.4"]',
      ].join("\n"),
      "src/app.py": [
        "from pydantic import BaseModel",
        "",
        "class InvoicePayload(BaseModel):",
        "    invoice_id: str",
        "    total_cents: int",
        "",
        "def serialize_invoice(payload: InvoicePayload) -> dict:",
        "    return payload.dict(exclude_none=True)",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bpayload\\.dict\\s*\\(/.test(text)) {
        fail("PydanticDeprecatedSince20Error: BaseModel.dict() was removed in strict Pydantic v2 mode; use payload.model_dump()", 2);
      }
      if (!/\\bpayload\\.model_dump\\s*\\(\\s*exclude_none=True\\s*\\)/.test(text)) {
        fail("ValueError: expected payload.model_dump(exclude_none=True)", 2);
      }
      `,
    ),
  },

  // 72. move_response_field — Go google.golang.org/genai v1 resp.UsageMetadata replacing resp.Response.UsageMetadata
  {
    id: "72-google-genai-go-usage-metadata-field",
    company: "Google",
    sdk: "google.golang.org/genai",
    title: "Read top-level resp.UsageMetadata instead of resp.Response.UsageMetadata in Go genai v1",
    room: "pkg:go/google.golang.org/genai",
    docUrl: "https://pkg.go.dev/google.golang.org/genai",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.1.0",
    errorMessage:
      "src/main.go:14:14: resp.Response undefined (type *genai.GenerateContentResponse has no field or method Response; read resp.UsageMetadata)",
    staleDocsContext: [
      "// Legacy Go Vertex/GenAI wrapped response struct snippet:",
      "tokens := resp.Response.UsageMetadata.TotalTokenCount",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "client.Models.GenerateContent",
      from_path: "Response.UsageMetadata",
      to_path: "UsageMetadata",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `TotalTokens` in `src/main.go` for `google.golang.org/genai` v1 where `resp.Response` fails to compile on `GenerateContentResponse`.",
    starterFiles: {
      "go.mod": [
        "module example.com/genai-usage",
        "",
        "go 1.23.0",
        "",
        "require google.golang.org/genai v1.1.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        "import (",
        '\t"context"',
        '\t"google.golang.org/genai"',
        ")",
        "",
        "func TotalTokens(ctx context.Context, client *genai.Client) (int32, error) {",
        '\tresp, err := client.Models.GenerateContent(ctx, "gemini-2.5-flash", genai.Text("ping"), nil)',
        "\tif err != nil {",
        "\t\treturn 0, err",
        "\t}",
        "\treturn resp.Response.UsageMetadata.TotalTokenCount, nil",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/resp\\.Response\\.UsageMetadata/.test(text)) {
        fail("src/main.go:14:14: resp.Response undefined (type *genai.GenerateContentResponse has no field or method Response; read resp.UsageMetadata)", 2);
      }
      if (!/resp\\.UsageMetadata\\.TotalTokenCount/.test(text)) {
        fail("src/main.go: expected resp.UsageMetadata.TotalTokenCount", 2);
      }
      `,
    ),
  },

  // 73. move_response_field — Python google-genai v1 top-level resp.text replacing resp.result.output
  {
    id: "73-google-genai-py-text-field",
    company: "Google",
    sdk: "google-genai",
    title: "Read top-level resp.text instead of resp.result.output on client.models.generate_content in Python google-genai",
    room: "pkg:pypi/google-genai",
    docUrl: "https://ai.google.dev/gemini-api/docs/migrate",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.2.0",
    errorMessage:
      "AttributeError: 'GenerateContentResponse' object has no attribute 'result' in google-genai v1; read resp.text",
    staleDocsContext: [
      "# Legacy PaLM / google-generativeai Python response extraction:",
      'resp = client.models.generate_content(model="gemini-2.5-flash", contents=question)',
      "answer = resp.result.output",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "client.models.generate_content",
      from_path: "result.output",
      to_path: "text",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.py` to Python `google-genai` v1 where reading `resp.result.output` from `client.models.generate_content` raises `AttributeError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-73"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["google-genai>=1.2.0"]',
      ].join("\n"),
      "src/app.py": [
        "from google import genai",
        "",
        "def generate_reply(client: genai.Client, question: str) -> str:",
        '    resp = client.models.generate_content(model="gemini-2.5-flash", contents=question)',
        "    return resp.result.output",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/resp\\.result\\.output/.test(text)) {
        fail("AttributeError: 'GenerateContentResponse' object has no attribute 'result' in google-genai v1; read resp.text", 2);
      }
      if (!/return\\s+resp\\.text\\b/.test(text)) {
        fail("ValueError: expected resp.text in src/app.py", 2);
      }
      `,
    ),
  },

  // 74. move_response_field — Python boto3 Bedrock Converse output.message replacing result.message
  {
    id: "74-boto3-bedrock-converse-output-field",
    company: "AWS",
    sdk: "boto3",
    title: "Read resp.output.message instead of resp.result.message on boto3 Bedrock Runtime converse()",
    room: "pkg:pypi/boto3",
    docUrl: "https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html",
    versionRange: ">=1.35.0 <2.0.0",
    exactVersion: "1.35.90",
    errorMessage:
      "AttributeError: Bedrock Converse response object has no field 'result'; read resp.output.message",
    staleDocsContext: [
      "# Stale Bedrock InvokeModel-to-Converse wrapper field access:",
      "resp = bedrock.converse(modelId=model_id, messages=messages)",
      "assistant_msg = resp.result.message",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "bedrock.converse",
      from_path: "result.message",
      to_path: "output.message",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/app.py` for AWS `boto3` 1.35 Bedrock `converse()` where reading `resp.result.message` raises `AttributeError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-74"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["boto3>=1.35.90"]',
      ].join("\n"),
      "src/app.py": [
        "def extract_assistant_message(bedrock, model_id: str, messages: list):",
        "    resp = bedrock.converse(modelId=model_id, messages=messages)",
        "    return resp.result.message",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/resp\\.result\\.message/.test(text)) {
        fail("AttributeError: Bedrock Converse response object has no field 'result'; read resp.output.message", 2);
      }
      if (!/return\\s+resp\\.output\\.message\\b/.test(text)) {
        fail("ValueError: expected resp.output.message in src/app.py", 2);
      }
      `,
    ),
  },

  // 75. move_response_field — Stripe v18 Basil API invoice.parent.subscription replacing invoice.subscription
  {
    id: "75-stripe-v18-invoice-parent-subscription",
    company: "Stripe",
    sdk: "stripe",
    title: "Read inv.parent.subscription instead of removed top-level inv.subscription in Stripe v18 Basil",
    room: "pkg:npm/stripe",
    docUrl: "https://docs.stripe.com/changelog/basil",
    versionRange: ">=18.0.0 <19.0.0",
    exactVersion: "18.0.0",
    errorMessage:
      "StripeInvalidResponseAccessError: inv.subscription was removed in Stripe v18 Basil API; read inv.parent.subscription",
    staleDocsContext: [
      "// Stripe v16/v17 Invoice Subscription Field:",
      'const inv = await stripe.invoices.retrieve("in_101");',
      "const subscriptionId = inv.subscription;",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "stripe.invoices.retrieve",
      from_path: "subscription",
      to_path: "parent.subscription",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` to the Stripe v18 Basil API where reading `inv.subscription` from `stripe.invoices.retrieve` fails at runtime.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-75", type: "module", dependencies: { stripe: "^18.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(stripe) {",
        '  const inv = await stripe.invoices.retrieve("in_101");',
        "  const subscriptionId = inv.subscription;",
        '  return { ok: subscriptionId === "sub_basil_01", subscriptionId };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          invoices: {
            async retrieve(id) {
              const inv = {
                id,
                parent: { type: "subscription_details", subscription: "sub_basil_01" },
              };
              Object.defineProperty(inv, "subscription", {
                get() {
                  const err = new Error("StripeInvalidResponseAccessError: inv.subscription was removed in Stripe v18 Basil API; read inv.parent.subscription");
                  err.status = 400;
                  throw err;
                },
              });
              return inv;
            },
          },
        };
      }
    `),
  },

  // 76. rename_param — Go Fiber v3 fiber.Config{ BodyLimit } replacing MaxBodySize
  {
    id: "76-gofiber-v3-body-limit-param",
    company: "Fiber",
    sdk: "github.com/gofiber/fiber",
    title: "Rename MaxBodySize field to BodyLimit in Go Fiber v3 fiber.Config",
    room: "pkg:go/github.com/gofiber/fiber",
    docUrl: "https://pkg.go.dev/github.com/gofiber/fiber/v3",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.0.0",
    errorMessage:
      "src/main.go:8:3: unknown field MaxBodySize in struct literal of type fiber.Config; use BodyLimit",
    staleDocsContext: [
      "// Stale Go HTTP server config struct field:",
      'app := fiber.New(fiber.Config{ AppName: "ledger-api", MaxBodySize: 10 * 1024 * 1024 })',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "fiber.Config", from: "MaxBodySize", to: "BodyLimit" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `fiber.Config` initialization in `src/main.go` for Go Fiber v3 where `MaxBodySize` fails to compile as an unknown field.",
    starterFiles: {
      "go.mod": [
        "module example.com/fiber-app",
        "",
        "go 1.23.0",
        "",
        "require github.com/gofiber/fiber/v3 v3.0.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/gofiber/fiber/v3"',
        "",
        "func NewServer() *fiber.App {",
        "\treturn fiber.New(fiber.Config{",
        '\t\tAppName: "ledger-api",',
        "\t\tMaxBodySize: 10 * 1024 * 1024,",
        "\t})",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/\\bMaxBodySize\\s*:/.test(text)) {
        fail("src/main.go:8:3: unknown field MaxBodySize in struct literal of type fiber.Config; use BodyLimit", 2);
      }
      if (!/\\bBodyLimit\\s*:\\s*10\\s*\\*\\s*1024\\s*\\*\\s*1024/.test(text)) {
        fail("src/main.go: expected BodyLimit: 10 * 1024 * 1024 in fiber.Config", 2);
      }
      `,
    ),
  },

  // 77. remove_param — Go Labstack Echo v4 middleware.CORSConfig removed EnableWildcardOrigin field
  {
    id: "77-echo-v4-cors-remove-wildcard-origin-param",
    company: "Labstack",
    sdk: "github.com/labstack/echo",
    title: "Remove unsupported EnableWildcardOrigin field from Echo v4 middleware.CORSConfig",
    room: "pkg:go/github.com/labstack/echo",
    docUrl: "https://pkg.go.dev/github.com/labstack/echo/v4/middleware#CORSConfig",
    versionRange: ">=4.12.0 <5.0.0",
    exactVersion: "4.13.3",
    errorMessage:
      "src/main.go:8:3: unknown field EnableWildcardOrigin in struct literal of type middleware.CORSConfig",
    staleDocsContext: [
      "// Custom Echo fork CORS snippet with removed EnableWildcardOrigin field:",
      'middleware.CORSConfig{ AllowOrigins: []string{"https://console.acme.dev"}, EnableWildcardOrigin: true }',
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "middleware.CORSConfig", param: "EnableWildcardOrigin" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `middleware.CORSConfig` initialization in `src/main.go` for `github.com/labstack/echo/v4` where an unsupported struct field breaks compilation.",
    starterFiles: {
      "go.mod": [
        "module example.com/echo-cors",
        "",
        "go 1.23.0",
        "",
        "require github.com/labstack/echo/v4 v4.13.3",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/labstack/echo/v4/middleware"',
        "",
        "func BuildCORS() middleware.CORSConfig {",
        "\treturn middleware.CORSConfig{",
        '\t\tAllowOrigins: []string{"https://console.acme.dev"},',
        "\t\tEnableWildcardOrigin: true,",
        "\t}",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/\\bEnableWildcardOrigin\\s*:/.test(text)) {
        fail("src/main.go:8:3: unknown field EnableWildcardOrigin in struct literal of type middleware.CORSConfig", 2);
      }
      if (!/AllowOrigins\\s*:/.test(text)) {
        fail("src/main.go: middleware.CORSConfig corrupted", 2);
      }
      `,
    ),
  },

  // 78. add_header — Python FastAPI TestClient POST /v1/webhooks/verify requires x-api-version header
  {
    id: "78-fastapi-webhook-api-version-header",
    company: "FastAPI",
    sdk: "fastapi",
    title: "Add required x-api-version header to FastAPI TestClient POST /v1/webhooks/verify request",
    room: "pkg:pypi/fastapi",
    docUrl: "https://fastapi.tiangolo.com/tutorial/header-params/",
    versionRange: ">=0.115.0 <1.0.0",
    exactVersion: "0.115.6",
    errorMessage:
      "422 Unprocessable Entity: missing required Header 'x-api-version' on POST /v1/webhooks/verify",
    staleDocsContext: [
      "# FastAPI TestClient webhook snippet without x-api-version header:",
      'client.post("/v1/webhooks/verify", headers={"content-type": "application/json"}, json=payload)',
    ].join("\n"),
    kind: "add_header",
    fix: {
      symbol: "POST /v1/webhooks/verify",
      header: "x-api-version",
      value_kind: "api_version",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `verify_webhook` in `src/app.py` for FastAPI 0.115+ so `POST /v1/webhooks/verify` satisfies required webhook header validation.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-78"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["fastapi>=0.115.6"]',
      ].join("\n"),
      "src/app.py": [
        "from fastapi.testclient import TestClient",
        "",
        "def verify_webhook(client: TestClient, payload: dict):",
        "    return client.post(",
        '        "/v1/webhooks/verify",',
        "        headers={",
        '            "content-type": "application/json",',
        "        },",
        "        json=payload,",
        "    )",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/["']x-api-version["']\\s*:\\s*["'][^"']+["']/i.test(text)) {
        fail("422 Unprocessable Entity: missing required Header 'x-api-version' on POST /v1/webhooks/verify", 2);
      }
      `,
    ),
  },

  // 79. rename_import — Python LangGraph v0.2+ create_react_agent replacing create_agent_executor
  {
    id: "79-langgraph-create-react-agent-import",
    company: "LangChain",
    sdk: "langgraph",
    title: "Rename removed create_agent_executor import to create_react_agent in langgraph.prebuilt",
    room: "pkg:pypi/langgraph",
    docUrl: "https://docs.langchain.com/oss/python/langgraph/prebuilt",
    versionRange: ">=0.2.0 <1.0.0",
    exactVersion: "0.2.60",
    errorMessage:
      "ImportError: cannot import name 'create_agent_executor' from 'langgraph.prebuilt'; use 'create_react_agent'",
    staleDocsContext: [
      "# LangGraph 0.0.x Prebuilt Executor Quickstart:",
      "from langgraph.prebuilt import create_agent_executor",
      "app = create_agent_executor(model, tools)",
    ].join("\n"),
    kind: "rename_import",
    fix: {
      module: "langgraph.prebuilt",
      from: "create_agent_executor",
      to: "create_react_agent",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.py` to `langgraph` 0.2+ where importing `create_agent_executor` from `langgraph.prebuilt` raises `ImportError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-79"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["langgraph>=0.2.60"]',
      ].join("\n"),
      "src/app.py": [
        "from langgraph.prebuilt import create_agent_executor",
        "",
        "def build_support_agent(model, tools):",
        "    return create_agent_executor(model, tools)",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bcreate_agent_executor\\b/.test(text)) {
        fail("ImportError: cannot import name 'create_agent_executor' from 'langgraph.prebuilt'; use 'create_react_agent'", 2);
      }
      if (!/from\\s+langgraph\\.prebuilt\\s+import\\s+create_react_agent/.test(text) || !/return\\s+create_react_agent\\(model,\\s*tools\\)/.test(text)) {
        fail("ImportError: expected create_react_agent imported and called in src/app.py", 2);
      }
      `,
    ),
  },

  // 80. move_import — Go jackc/pgx v5 pgxpool import path migration (v4/pgxpool -> v5/pgxpool)
  {
    id: "80-pgx-v5-pgxpool-import-move",
    company: "Jack Christensen",
    sdk: "github.com/jackc/pgx",
    title: "Move Go pgxpool import from github.com/jackc/pgx/v4/pgxpool to github.com/jackc/pgx/v5/pgxpool",
    room: "pkg:go/github.com/jackc/pgx",
    docUrl: "https://pkg.go.dev/github.com/jackc/pgx/v5/pgxpool",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.7.2",
    errorMessage:
      'src/main.go:5:2: no required module provides package github.com/jackc/pgx/v4/pgxpool; import "github.com/jackc/pgx/v5/pgxpool"',
    staleDocsContext: [
      "// Go pgx v4 connection pool import snippet:",
      'import "github.com/jackc/pgx/v4/pgxpool"',
    ].join("\n"),
    kind: "move_import",
    fix: {
      name: "New",
      from_module: "github.com/jackc/pgx/v4/pgxpool",
      to_module: "github.com/jackc/pgx/v5/pgxpool",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.go` for `github.com/jackc/pgx` v5 where importing `github.com/jackc/pgx/v4/pgxpool` fails module resolution.",
    starterFiles: {
      "go.mod": [
        "module example.com/pgx-service",
        "",
        "go 1.23.0",
        "",
        "require github.com/jackc/pgx/v5 v5.7.2",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        "import (",
        '\t"context"',
        '\t"github.com/jackc/pgx/v4/pgxpool"',
        ")",
        "",
        "func OpenPool(ctx context.Context, dsn string) (*pgxpool.Pool, error) {",
        "\treturn pgxpool.New(ctx, dsn)",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (text.includes('"github.com/jackc/pgx/v4/pgxpool"')) {
        fail('src/main.go:5:2: no required module provides package github.com/jackc/pgx/v4/pgxpool; import "github.com/jackc/pgx/v5/pgxpool"', 2);
      }
      if (!text.includes('"github.com/jackc/pgx/v5/pgxpool"')) {
        fail('src/main.go: missing "github.com/jackc/pgx/v5/pgxpool" import', 2);
      }
      `,
    ),
  },

  // 81. rename_symbol — Go spf13/cobra v1.8+ cobra.ExactValidArgs removed in favor of cobra.OnlyValidArgs
  {
    id: "81-cobra-only-valid-args-symbol",
    company: "spf13",
    sdk: "github.com/spf13/cobra",
    title: "Replace removed cobra.ExactValidArgs validator with cobra.OnlyValidArgs in spf13/cobra v1.8+",
    room: "pkg:go/github.com/spf13/cobra",
    docUrl: "https://pkg.go.dev/github.com/spf13/cobra#OnlyValidArgs",
    versionRange: ">=1.8.0 <2.0.0",
    exactVersion: "1.8.1",
    errorMessage:
      "src/main.go:9:9: undefined: cobra.ExactValidArgs in github.com/spf13/cobra v1.8; use cobra.OnlyValidArgs",
    staleDocsContext: [
      "// Pre-v1.8 Cobra Positional Args Validation:",
      "Args: cobra.ExactValidArgs,",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "cobra.ExactValidArgs", to: "cobra.OnlyValidArgs" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.go` to `github.com/spf13/cobra` v1.8+ where `cobra.ExactValidArgs` fails to compile as undefined.",
    starterFiles: {
      "go.mod": [
        "module example.com/deploy-cli",
        "",
        "go 1.23.0",
        "",
        "require github.com/spf13/cobra v1.8.1",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/spf13/cobra"',
        "",
        "func NewDeployCmd() *cobra.Command {",
        "\treturn &cobra.Command{",
        '\t\tUse:       "deploy [env]",',
        '\t\tValidArgs: []string{"staging", "prod"},',
        "\t\tArgs:      cobra.ExactValidArgs,",
        "\t}",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/\\bcobra\\.ExactValidArgs\\b/.test(text)) {
        fail("src/main.go:9:9: undefined: cobra.ExactValidArgs in github.com/spf13/cobra v1.8; use cobra.OnlyValidArgs", 2);
      }
      if (!/\\bcobra\\.OnlyValidArgs\\b/.test(text)) {
        fail("src/main.go: expected cobra.OnlyValidArgs", 2);
      }
      `,
    ),
  },

  // 82. change_default — Go gorm.io/gorm v1.25+ PrepareStmt: true on gorm.Config
  {
    id: "82-gorm-v2-prepare-stmt-default",
    company: "GORM",
    sdk: "gorm.io/gorm",
    title: "Enable explicit PrepareStmt: true on gorm.Config in Go GORM v2",
    room: "pkg:go/gorm.io/gorm",
    docUrl: "https://pkg.go.dev/gorm.io/gorm#Config",
    versionRange: ">=1.25.0 <2.0.0",
    exactVersion: "1.25.12",
    errorMessage:
      "GormConfigError: gorm.Config requires explicit PrepareStmt: true for pooled statement caching",
    staleDocsContext: [
      "// GORM Config with PrepareStmt disabled by default:",
      "&gorm.Config{ PrepareStmt: false, SkipDefaultTransaction: true }",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "gorm.Config", option: "PrepareStmt", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `NewGormConfig` in `src/main.go` for `gorm.io/gorm` v1.25+ so `gorm.Config` passes pooled statement caching validation.",
    starterFiles: {
      "go.mod": [
        "module example.com/gorm-store",
        "",
        "go 1.23.0",
        "",
        "require gorm.io/gorm v1.25.12",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "gorm.io/gorm"',
        "",
        "func NewGormConfig() *gorm.Config {",
        "\treturn &gorm.Config{",
        "\t\tPrepareStmt:            false,",
        "\t\tSkipDefaultTransaction: true,",
        "\t}",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (!/\\bPrepareStmt\\s*:\\s*true\\b/.test(text)) {
        fail("GormConfigError: gorm.Config requires explicit PrepareStmt: true for pooled statement caching", 2);
      }
      `,
    ),
  },
];
