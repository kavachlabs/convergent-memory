import { evidenceFromExitCodes } from "@cm/client-core";
import type { LiftTask } from "./types";
import { makeChildFileVerifier } from "./verifiers";

export const BATCH_B_LIFT_TASKS: readonly LiftTask[] = [
  // =========================================================================
  // Batch B (83..100) — Polyglot Breaking-Change Tasks
  // Covers Go Modules, Python (PyPI), Rust (Crates), and DevOps/Test CLIs
  // =========================================================================

  // 83. config_key — Astral uv CLI uv.toml top-level index-url moved under [pip] index-url
  {
    id: "83-uv-toml-pip-index-url-config",
    company: "Astral",
    sdk: "uv",
    title: "Move deprecated top-level index-url to pip.index-url in uv.toml",
    room: "cli:uv",
    docUrl: "https://docs.astral.sh/uv/configuration/files/",
    versionRange: ">=0.5.0 <1.0.0",
    exactVersion: "0.5.14",
    errorMessage:
      "error: Failed to parse `uv.toml`: unknown top-level field `index-url`; configure `[pip] index-url` or `[[index]]`",
    staleDocsContext: [
      "# Early uv.toml top-level index configuration:",
      'index-url = "https://pypi.acme.internal/simple"',
    ].join("\n"),
    kind: "config_key",
    fix: { file: "uv.toml", from: "index-url", to: "pip.index-url" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `uv.toml` for `uv` 0.5+ where configuring `index-url` at the root fails schema validation.",
    starterFiles: {
      "uv.toml": [
        'cache-dir = ".uv-cache"',
        'index-url = "https://pypi.acme.internal/simple"',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "uv.toml",
      `
      const beforePip = text.split(/^\\[pip\\]/m)[0] ?? "";
      const afterPip = text.split(/^\\[pip\\]/m)[1] ?? "";
      if (/^\\s*index-url\\s*=/m.test(beforePip) || !/^\\s*index-url\\s*=\\s*"https:\\/\\/pypi\\.acme\\.internal\\/simple"/m.test(afterPip)) {
        fail("error: Failed to parse \`uv.toml\`: unknown top-level field \`index-url\`; configure \`[pip] index-url\` or \`[[index]]\`", 2);
      }
      `,
    ),
  },

  // 84. make_async — Python asyncpg conn.fetch(sql) coroutine must be awaited
  {
    id: "84-asyncpg-async-conn-fetch",
    company: "MagicStack",
    sdk: "asyncpg",
    title: "Await asyncpg Connection.fetch(query) coroutine before iterating rows",
    room: "pkg:pypi/asyncpg",
    docUrl: "https://magicstack.github.io/asyncpg/current/api/index.html",
    versionRange: ">=0.30.0 <1.0.0",
    exactVersion: "0.30.0",
    errorMessage:
      "TypeError: 'coroutine' object is not iterable; await conn.fetch() in asyncpg",
    staleDocsContext: [
      "# psycopg2-to-asyncpg port missing await on conn.fetch:",
      'rows = conn.fetch("SELECT id, email FROM accounts WHERE active = $1", True)',
      "return [dict(r) for r in rows]",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "conn.fetch", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `list_active_accounts` in `src/app.py` for `asyncpg` 0.30 where `conn.fetch(...)` raises `TypeError` when iterating rows.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-84"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["asyncpg>=0.30.0"]',
      ].join("\n"),
      "src/app.py": [
        "import asyncpg",
        "",
        "async def list_active_accounts(conn: asyncpg.Connection) -> list[dict]:",
        '    rows = conn.fetch("SELECT id, email FROM accounts WHERE active = $1", True)',
        "    return [dict(r) for r in rows]",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/await\\s+conn\\.fetch\\s*\\(/.test(text)) {
        fail("TypeError: 'coroutine' object is not iterable; await conn.fetch() in asyncpg", 2);
      }
      `,
    ),
  },

  // 85. make_async — Python upstash-redis asyncio Redis.get(key) must be awaited
  {
    id: "85-upstash-redis-py-async-get",
    company: "Upstash",
    sdk: "upstash-redis",
    title: "Await asynchronous redis.get(key) call on upstash_redis.asyncio.Redis",
    room: "pkg:pypi/upstash-redis",
    docUrl: "https://upstash.com/docs/redis/sdks/py/overview",
    versionRange: ">=1.2.0 <2.0.0",
    exactVersion: "1.3.0",
    errorMessage:
      "TypeError: upstash_redis.asyncio.Redis.get() returns a coroutine; await redis.get(key)",
    staleDocsContext: [
      "# Synchronous upstash_redis.Redis snippet copied into async FastAPI handler:",
      "from upstash_redis.asyncio import Redis",
      'raw = redis.get("feature:flags")',
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "redis.get", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `read_cached_flag` in `src/app.py` for `upstash-redis` 1.3 where calling `redis.get(cache_key)` fails with `TypeError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-85"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["upstash-redis>=1.3.0"]',
      ].join("\n"),
      "src/app.py": [
        "from upstash_redis.asyncio import Redis",
        "",
        "async def read_cached_flag(redis: Redis, cache_key: str) -> str | None:",
        "    cached = redis.get(cache_key)",
        "    return cached",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/await\\s+redis\\.get\\s*\\(\\s*cache_key\\s*\\)/.test(text)) {
        fail("TypeError: upstash_redis.asyncio.Redis.get() returns a coroutine; await redis.get(key)", 2);
      }
      `,
    ),
  },

  // 86. replace_chain — Go google.golang.org/grpc v1.63+ grpc.NewClient replacing deprecated grpc.Dial
  {
    id: "86-grpc-go-new-client-chain",
    company: "gRPC",
    sdk: "google.golang.org/grpc",
    title: "Replace deprecated grpc.Dial with grpc.NewClient in google.golang.org/grpc v1.63+",
    room: "pkg:go/google.golang.org/grpc",
    docUrl: "https://pkg.go.dev/google.golang.org/grpc#NewClient",
    versionRange: ">=1.63.0 <2.0.0",
    exactVersion: "1.69.2",
    errorMessage:
      "src/main.go:10:9: SA1019: grpc.Dial is deprecated and disallowed by lint gate in grpc-go v1.63+; use grpc.NewClient",
    staleDocsContext: [
      "// Pre-v1.63 grpc-go Client Connection Quickstart:",
      "conn, err := grpc.Dial(target, grpc.WithTransportCredentials(insecure.NewCredentials()))",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "grpc.Dial", to_symbol: "grpc.NewClient" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.go` to `google.golang.org/grpc` v1.63+ where `grpc.Dial` fails the deprecation lint gate.",
    starterFiles: {
      "go.mod": [
        "module example.com/grpc-caller",
        "",
        "go 1.23.0",
        "",
        "require google.golang.org/grpc v1.69.2",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        "import (",
        '\t"google.golang.org/grpc"',
        '\t"google.golang.org/grpc/credentials/insecure"',
        ")",
        "",
        "func ConnectInternal(target string) (*grpc.ClientConn, error) {",
        "\treturn grpc.Dial(target, grpc.WithTransportCredentials(insecure.NewCredentials()))",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/\\bgrpc\\.Dial\\s*\\(/.test(text)) {
        fail("src/main.go:10:9: SA1019: grpc.Dial is deprecated and disallowed by lint gate in grpc-go v1.63+; use grpc.NewClient", 2);
      }
      if (!/\\bgrpc\\.NewClient\\s*\\(\\s*target,/.test(text)) {
        fail("src/main.go: expected grpc.NewClient(target, ...)", 2);
      }
      `,
    ),
  },

  // 87. replace_chain — Rust clap v4 Command::new replacing removed App::new
  {
    id: "87-clap-v4-app-to-command-chain",
    company: "clap-rs",
    sdk: "clap",
    title: "Replace removed clap::App::new builder with clap::Command::new in clap v4",
    room: "pkg:crates/clap",
    docUrl: "https://docs.rs/clap/latest/clap/struct.Command.html",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.5.23",
    errorMessage:
      "error[E0433]: failed to resolve: use of undeclared type `App` in `App::new`; `clap::App` was removed in clap v4 in favor of `Command::new`",
    staleDocsContext: [
      "// Clap v2/v3 Builder Quickstart:",
      'let matches = App::new("forge").version("1.0").get_matches();',
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "App::new", to_symbol: "Command::new" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      'Migrate `src/main.rs` to `clap` v4 where `App::new("forge")` fails to compile with `E0433`.',
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-87"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'clap = "4.5.23"',
      ].join("\n"),
      "src/main.rs": [
        "use clap::Command;",
        "",
        "pub fn build_cli() -> Command {",
        '    App::new("forge").version("1.0.0")',
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\bApp::new\\s*\\(/.test(text)) {
        fail("error[E0433]: failed to resolve: use of undeclared type \`App\` in \`App::new\`; \`clap::App\` was removed in clap v4 in favor of \`Command::new\`", 2);
      }
      if (!/\\bCommand::new\\s*\\(\\s*"forge"\\s*\\)/.test(text)) {
        fail("error[E0433]: expected Command::new(\\"forge\\") in src/main.rs", 2);
      }
      `,
    ),
  },

  // 88. replace_chain — Rust reqwest 0.12 Client::new() replacing removed Client::from_env()
  {
    id: "88-reqwest-v012-client-builder-chain",
    company: "Sean McArthur",
    sdk: "reqwest",
    title: "Replace removed Client::from_env() with Client::new() in reqwest 0.12",
    room: "pkg:crates/reqwest",
    docUrl: "https://docs.rs/reqwest/latest/reqwest/struct.Client.html",
    versionRange: ">=0.12.0 <0.13.0",
    exactVersion: "0.12.9",
    errorMessage:
      "error[E0599]: no function or associated item named `from_env` found for struct `reqwest::Client`; use `Client::new`",
    staleDocsContext: [
      "// Legacy reqwest env-proxy constructor snippet:",
      "use reqwest::Client;",
      "let client = Client::from_env();",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "Client::from_env", to_symbol: "Client::new" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.rs` to `reqwest` 0.12 where `Client::from_env()` fails to compile with `E0599`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-88"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'reqwest = "0.12.9"',
      ].join("\n"),
      "src/main.rs": [
        "use reqwest::Client;",
        "",
        "pub fn http_client() -> Client {",
        "    Client::from_env()",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/Client::from_env\\s*\\(/.test(text)) {
        fail("error[E0599]: no function or associated item named \`from_env\` found for struct \`reqwest::Client\`; use \`Client::new\`", 2);
      }
      if (!/Client::new\\s*\\(\\s*\\)/.test(text)) {
        fail("error[E0599]: expected Client::new() in src/main.rs", 2);
      }
      `,
    ),
  },

  // 89. move_response_field — Python openai SDK Responses API resp.output_text replacing resp.data.content
  {
    id: "89-openai-py-responses-output-text-field",
    company: "OpenAI",
    sdk: "openai",
    title: "Read resp.output_text instead of resp.data.content on Python OpenAI client.responses.create",
    room: "pkg:pypi/openai",
    docUrl: "https://platform.openai.com/docs/guides/responses-vs-chat-completions",
    versionRange: ">=1.66.0 <3.0.0",
    exactVersion: "1.68.0",
    errorMessage:
      "AttributeError: 'Response' object has no attribute 'data' on client.responses.create; read resp.output_text",
    staleDocsContext: [
      "# Stale Python Responses draft reading nested resp.data.content:",
      'resp = client.responses.create(model="gpt-4.1-mini", input=prompt)',
      "text = resp.data.content",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "client.responses.create",
      from_path: "data.content",
      to_path: "output_text",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.py` for Python `openai` 1.68+ Responses API where reading `resp.data.content` from `client.responses.create` raises `AttributeError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-89"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["openai>=1.68.0"]',
      ].join("\n"),
      "src/app.py": [
        "from openai import OpenAI",
        "",
        "def run_response(client: OpenAI, prompt: str) -> str:",
        '    resp = client.responses.create(model="gpt-4.1-mini", input=prompt)',
        "    return resp.data.content",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/resp\\.data\\.content/.test(text)) {
        fail("AttributeError: 'Response' object has no attribute 'data' on client.responses.create; read resp.output_text", 2);
      }
      if (!/return\\s+resp\\.output_text\\b/.test(text)) {
        fail("ValueError: expected resp.output_text in src/app.py", 2);
      }
      `,
    ),
  },

  // 90. move_response_field — Go github.com/redis/go-redis/v9 stats.Hits replacing stats.Counts.Hits
  {
    id: "90-go-redis-v9-pool-stats-hits-field",
    company: "Redis",
    sdk: "github.com/redis/go-redis",
    title: "Read top-level stats.Hits instead of stats.Counts.Hits on go-redis v9 rdb.PoolStats()",
    room: "pkg:go/github.com/redis/go-redis",
    docUrl: "https://pkg.go.dev/github.com/redis/go-redis/v9#PoolStats",
    versionRange: ">=9.0.0 <10.0.0",
    exactVersion: "9.7.0",
    errorMessage:
      "src/main.go:9:15: stats.Counts undefined (type *redis.PoolStats has no field or method Counts; read stats.Hits)",
    staleDocsContext: [
      "// Custom wrapper pool stats access migrating to go-redis/v9:",
      "stats := rdb.PoolStats()",
      "hits := stats.Counts.Hits",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "rdb.PoolStats",
      from_path: "Counts.Hits",
      to_path: "Hits",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `PoolHitCount` in `src/main.go` for `github.com/redis/go-redis/v9` where `stats.Counts` fails to compile on `*redis.PoolStats`.",
    starterFiles: {
      "go.mod": [
        "module example.com/redis-metrics",
        "",
        "go 1.23.0",
        "",
        "require github.com/redis/go-redis/v9 v9.7.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/redis/go-redis/v9"',
        "",
        "func PoolHitCount(rdb *redis.Client) uint32 {",
        "\tstats := rdb.PoolStats()",
        "\treturn stats.Counts.Hits",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/stats\\.Counts\\.Hits/.test(text)) {
        fail("src/main.go:9:15: stats.Counts undefined (type *redis.PoolStats has no field or method Counts; read stats.Hits)", 2);
      }
      if (!/return\\s+stats\\.Hits\\b/.test(text)) {
        fail("src/main.go: expected stats.Hits", 2);
      }
      `,
    ),
  },

  // 91. move_response_field — Rust tonic 0.12 gRPC response wrapper resp.payload.status replacing resp.body.status
  {
    id: "91-tonic-v012-response-payload-status-field",
    company: "Tokio",
    sdk: "tonic",
    title: "Read resp.payload.status instead of resp.body.status on tonic v0.12 HealthResponse",
    room: "pkg:crates/tonic",
    docUrl: "https://docs.rs/tonic/latest/tonic/struct.Response.html",
    versionRange: ">=0.12.0 <0.13.0",
    exactVersion: "0.12.3",
    errorMessage:
      "error[E0609]: no field `body` on type `HealthEnvelope` in tonic 0.12; read `resp.payload.status`",
    staleDocsContext: [
      "// Pre-0.12 proto envelope struct field access:",
      "let resp = client.check_health(req).await?;",
      "let status = resp.body.status;",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "client.check_health",
      from_path: "body.status",
      to_path: "payload.status",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `extract_health_code` in `src/main.rs` for `tonic` 0.12 where accessing `resp.body.status` on `HealthEnvelope` fails with `E0609`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-91"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'tonic = "0.12.3"',
      ].join("\n"),
      "src/main.rs": [
        "pub struct HealthPayload { pub status: i32 }",
        "pub struct HealthEnvelope { pub payload: HealthPayload }",
        "",
        "pub fn extract_health_code(resp: HealthEnvelope) -> i32 {",
        "    resp.body.status",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/resp\\.body\\.status/.test(text)) {
        fail("error[E0609]: no field \`body\` on type \`HealthEnvelope\` in tonic 0.12; read \`resp.payload.status\`", 2);
      }
      if (!/resp\\.payload\\.status/.test(text)) {
        fail("error[E0609]: expected resp.payload.status in src/main.rs", 2);
      }
      `,
    ),
  },

  // 92. rename_param — LiteLLM Python completion(max_output_tokens -> max_completion_tokens)
  {
    id: "92-litellm-max-completion-tokens-param",
    company: "BerriAI",
    sdk: "litellm",
    title: "Rename max_output_tokens to max_completion_tokens in litellm.completion",
    room: "pkg:pypi/litellm",
    docUrl: "https://docs.litellm.ai/docs/completion/input",
    versionRange: ">=1.55.0 <2.0.0",
    exactVersion: "1.61.0",
    errorMessage:
      "LiteLLMBadRequestError: UnsupportedParamsError: completion() received unsupported keyword argument 'max_output_tokens'; use 'max_completion_tokens'",
    staleDocsContext: [
      "# Reasoning model draft snippet with wrong token limit kwarg:",
      'resp = completion(model="openai/o3-mini", messages=msgs, max_output_tokens=512)',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "completion", from: "max_output_tokens", to: "max_completion_tokens" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `summarize_ticket` in `src/app.py` for `litellm` 1.61 where `completion(...)` rejects the `max_output_tokens` keyword argument.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-92"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["litellm>=1.61.0"]',
      ].join("\n"),
      "src/app.py": [
        "from litellm import completion",
        "",
        "def summarize_ticket(body: str):",
        "    return completion(",
        '        model="openai/o3-mini",',
        '        messages=[{"role": "user", "content": body}],',
        "        max_output_tokens=512,",
        "    )",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bmax_output_tokens\\s*=/.test(text)) {
        fail("LiteLLMBadRequestError: UnsupportedParamsError: completion() received unsupported keyword argument 'max_output_tokens'; use 'max_completion_tokens'", 2);
      }
      if (!/completion\\s*\\([\\s\\S]*\\bmax_completion_tokens\\s*=\\s*512/.test(text)) {
        fail("ValueError: completion() missing max_completion_tokens=512", 2);
      }
      `,
    ),
  },

  // 93. remove_param — Python SQLAlchemy 2.0 removed convert_unicode=True on create_engine
  {
    id: "93-sqlalchemy-2-remove-convert-unicode-param",
    company: "SQLAlchemy",
    sdk: "sqlalchemy",
    title: "Remove removed convert_unicode keyword argument from sqlalchemy.create_engine in SQLAlchemy 2.0",
    room: "pkg:pypi/sqlalchemy",
    docUrl: "https://docs.sqlalchemy.org/en/20/changelog/migration_20.html",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.0.36",
    errorMessage:
      "TypeError: Invalid argument(s) 'convert_unicode' sent to create_engine(), using configuration PGDialect_psycopg/QueuePool/Engine",
    staleDocsContext: [
      "# SQLAlchemy 1.3/1.4 Engine Creation Snippet:",
      'engine = create_engine(dsn, convert_unicode=True, pool_pre_ping=True)',
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "create_engine", param: "convert_unicode" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `build_db_engine` in `src/app.py` to SQLAlchemy 2.0 where `create_engine(...)` raises `TypeError` on a removed keyword argument.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-93"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["sqlalchemy>=2.0.36"]',
      ].join("\n"),
      "src/app.py": [
        "from sqlalchemy import create_engine",
        "",
        "def build_db_engine(dsn: str):",
        "    return create_engine(",
        "        dsn,",
        "        convert_unicode=True,",
        "        pool_pre_ping=True,",
        "    )",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bconvert_unicode\\s*=/.test(text)) {
        fail("TypeError: Invalid argument(s) 'convert_unicode' sent to create_engine(), using configuration PGDialect_psycopg/QueuePool/Engine", 2);
      }
      if (!/create_engine\\s*\\([\\s\\S]*pool_pre_ping\\s*=\\s*True/.test(text)) {
        fail("ValueError: create_engine() call corrupted", 2);
      }
      `,
    ),
  },

  // 94. add_header — Go github.com/go-chi/chi/v5 request headers map requiring x-request-id UUID header
  {
    id: "94-go-chi-v5-request-id-header",
    company: "go-chi",
    sdk: "github.com/go-chi/chi",
    title: "Add required x-request-id UUID trace header to go-chi v5 GET /v1/events request map",
    room: "pkg:go/github.com/go-chi/chi",
    docUrl: "https://pkg.go.dev/github.com/go-chi/chi/v5/middleware#RequestID",
    versionRange: ">=5.1.0 <6.0.0",
    exactVersion: "5.2.0",
    errorMessage:
      "400 missing_request_id: GET /v1/events behind chi middleware.RequestID requires x-request-id UUID header",
    staleDocsContext: [
      "// Go internal service request header map omitting x-request-id:",
      'headers := map[string]string{"accept": "application/json"}',
    ].join("\n"),
    kind: "add_header",
    fix: {
      symbol: "GET /v1/events",
      header: "x-request-id",
      value_kind: "uuid",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `BuildEventHeaders` in `src/main.go` for `github.com/go-chi/chi/v5` so `GET /v1/events` satisfies required tracing header validation.",
    starterFiles: {
      "go.mod": [
        "module example.com/chi-client",
        "",
        "go 1.23.0",
        "",
        "require github.com/go-chi/chi/v5 v5.2.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        "func BuildEventHeaders() map[string]string {",
        "\theaders := map[string]string{",
        '\t\t"accept": "application/json",',
        "\t}",
        "\treturn headers",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      const hasHeaderKey = /"x-request-id"\\s*:/i.test(text);
      const hasLiteralUuid = /"x-request-id"\\s*:\\s*"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/i.test(text);
      const hasDynamicUuid = hasHeaderKey && /(?:uuid\\.New|NewUUID|crypto\\/rand|fmt\\.Sprintf\\s*\\(\\s*"%08x|generateUUID|newUUID)/i.test(text);
      if (!hasLiteralUuid && !hasDynamicUuid) {
        fail("400 missing_request_id: GET /v1/events behind chi middleware.RequestID requires x-request-id UUID header", 2);
      }
      `,
    ),
  },

  // 95. min_version — Go github.com/gin-gonic/gin v1.11+ requires Go >= 1.23.0 in go.mod
  {
    id: "95-gin-go-123-min-runtime",
    company: "Gin",
    sdk: "github.com/gin-gonic/gin",
    title: "Bump Go toolchain directive to >=1.23.0 in go.mod for gin-gonic/gin v1.11",
    room: "pkg:go/github.com/gin-gonic/gin",
    docUrl: "https://pkg.go.dev/github.com/gin-gonic/gin",
    versionRange: ">=1.11.0 <2.0.0",
    exactVersion: "1.11.0",
    errorMessage:
      "go: github.com/gin-gonic/gin@v1.11.0 requires go >= 1.23.0 (running go 1.21.0 in go.mod)",
    staleDocsContext: [
      "// Older Gin Quickstart go.mod header:",
      "module example.com/gin-api",
      "go 1.21.0",
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "go", version: "1.23.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update the `go` directive in `go.mod` to satisfy the current `github.com/gin-gonic/gin` release minimum Go toolchain requirement.",
    starterFiles: {
      "go.mod": [
        "module example.com/gin-api",
        "",
        "go 1.21.0",
        "",
        "require github.com/gin-gonic/gin v1.11.0",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "go.mod",
      `
      const m = /^go\\s+([0-9.]+)/m.exec(text);
      if (!m || !gteSemver(m[1], "1.23.0")) {
        fail("go: github.com/gin-gonic/gin@v1.11.0 requires go >= 1.23.0 (running go 1.21.0 in go.mod)", 2);
      }
      `,
    ),
  },

  // 96. move_import — LangChain Python ChatOpenAI moved from langchain.chat_models to langchain_openai
  {
    id: "96-langchain-openai-chat-move-import",
    company: "LangChain",
    sdk: "langchain-openai",
    title: "Move ChatOpenAI import from langchain.chat_models to langchain_openai",
    room: "pkg:pypi/langchain-openai",
    docUrl: "https://docs.langchain.com/oss/python/integrations/chat/openai",
    versionRange: ">=0.3.0 <1.0.0",
    exactVersion: "0.3.5",
    errorMessage:
      "ImportError: cannot import name 'ChatOpenAI' from 'langchain.chat_models'; import from 'langchain_openai'",
    staleDocsContext: [
      "# Legacy LangChain ChatOpenAI Quickstart:",
      "from langchain.chat_models import ChatOpenAI",
    ].join("\n"),
    kind: "move_import",
    fix: {
      name: "ChatOpenAI",
      from_module: "langchain.chat_models",
      to_module: "langchain_openai",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.py` for `langchain-openai` 0.3+ where importing `ChatOpenAI` from `langchain.chat_models` raises `ImportError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-96"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["langchain-openai>=0.3.5"]',
      ].join("\n"),
      "src/app.py": [
        "from langchain.chat_models import ChatOpenAI",
        "",
        "def make_chat_model():",
        '    return ChatOpenAI(model="gpt-4o-mini", temperature=0)',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/from\\s+langchain\\.chat_models\\s+import/.test(text)) {
        fail("ImportError: cannot import name 'ChatOpenAI' from 'langchain.chat_models'; import from 'langchain_openai'", 2);
      }
      if (!/from\\s+langchain_openai\\s+import\\s+ChatOpenAI/.test(text)) {
        fail("ImportError: ChatOpenAI must be imported from langchain_openai", 2);
      }
      `,
    ),
  },

  // 97. rename_symbol — Rust hyper 1.0 service_fn replacing removed make_service_fn
  {
    id: "97-hyper-v1-service-fn-symbol-rename",
    company: "Hyper",
    sdk: "hyper",
    title: "Replace removed hyper::service::make_service_fn with service_fn in hyper 1.0",
    room: "pkg:crates/hyper",
    docUrl: "https://docs.rs/hyper/latest/hyper/service/fn.service_fn.html",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.5.2",
    errorMessage:
      "error[E0425]: cannot find function `make_service_fn` in module `hyper::service`; `make_service_fn` was removed in hyper 1.0 in favor of `service_fn`",
    staleDocsContext: [
      "// Hyper 0.14 Server Service Factory:",
      "use hyper::service::make_service_fn;",
      "let svc = make_service_fn(handle_request);",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "make_service_fn", to: "service_fn" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.rs` to `hyper` 1.0 where `make_service_fn` from `hyper::service` fails to compile with `E0425`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-97"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'hyper = { version = "1.5.2", features = ["server", "http1"] }',
      ].join("\n"),
      "src/main.rs": [
        "use hyper::service::make_service_fn;",
        "",
        "pub fn build_http_service<F>(handler: F) {",
        "    let _svc = make_service_fn(handler);",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\bmake_service_fn\\b/.test(text)) {
        fail("error[E0425]: cannot find function \`make_service_fn\` in module \`hyper::service\`; \`make_service_fn\` was removed in hyper 1.0 in favor of \`service_fn\`", 2);
      }
      if (!/use\\s+hyper::service::service_fn;/.test(text) || !/service_fn\\(handler\\)/.test(text)) {
        fail("error[E0425]: expected hyper::service::service_fn(handler)", 2);
      }
      `,
    ),
  },

  // 98. change_default — Rust sqlx 0.8 PgPoolOptions::new().test_before_acquire(true)
  {
    id: "98-sqlx-v08-test-before-acquire-default",
    company: "LaunchBadge",
    sdk: "sqlx",
    title: "Explicitly enable .test_before_acquire(true) on PgPoolOptions::new() in sqlx 0.8",
    room: "pkg:crates/sqlx",
    docUrl: "https://docs.rs/sqlx/latest/sqlx/pool/struct.PoolOptions.html",
    versionRange: ">=0.8.0 <0.9.0",
    exactVersion: "0.8.3",
    errorMessage:
      "SqlxPoolConfigError: PgPoolOptions::new() requires .test_before_acquire(true) after serverless PgBouncer idle resets in sqlx 0.8",
    staleDocsContext: [
      "// sqlx PoolOptions snippet with disabled acquire health check:",
      "PgPoolOptions::new().max_connections(10).test_before_acquire(false)",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "PgPoolOptions::new", option: "test_before_acquire", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `PgPoolOptions::new()` in `src/main.rs` for `sqlx` 0.8 so pooled connections pass idle health-check validation.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-98"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'sqlx = { version = "0.8.3", features = ["postgres", "runtime-tokio"] }',
      ].join("\n"),
      "src/main.rs": [
        "use sqlx::postgres::PgPoolOptions;",
        "",
        "pub fn configure_pool() -> PgPoolOptions {",
        "    PgPoolOptions::new().max_connections(10).test_before_acquire(false)",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (!/\\.test_before_acquire\\(\\s*true\\s*\\)/.test(text)) {
        fail("SqlxPoolConfigError: PgPoolOptions::new() requires .test_before_acquire(true) after serverless PgBouncer idle resets in sqlx 0.8", 2);
      }
      `,
    ),
  },

  // 99. min_version — Rust tokio 1.40+ requires rust-version >= 1.70.0 in Cargo.toml
  {
    id: "99-tokio-v140-rust-170-min-runtime",
    company: "Tokio",
    sdk: "tokio",
    title: "Bump package rust-version MSRV to >=1.70.0 in Cargo.toml for tokio 1.42",
    room: "pkg:crates/tokio",
    docUrl: "https://docs.rs/tokio/latest/tokio/",
    versionRange: ">=1.40.0 <2.0.0",
    exactVersion: "1.42.0",
    errorMessage:
      "error: package `tokio v1.42.0` cannot be built because it requires rustc 1.70.0 or newer (`rust-version = \"1.63.0\"` in Cargo.toml)",
    staleDocsContext: [
      "# Tokio 1.35 MSRV Cargo.toml template:",
      'rust-version = "1.63.0"',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "rust", version: "1.70.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `rust-version` in `Cargo.toml` to satisfy the current `tokio` release minimum supported Rust compiler requirement.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-99"',
        'version = "0.1.0"',
        'edition = "2021"',
        'rust-version = "1.63.0"',
        "",
        "[dependencies]",
        'tokio = "1.42.0"',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "Cargo.toml",
      `
      const m = /rust-version\\s*=\\s*"([^"]+)"/.exec(text);
      if (!m || !gteSemver(m[1], "1.70.0")) {
        fail('error: package \`tokio v1.42.0\` cannot be built because it requires rustc 1.70.0 or newer (\`rust-version = "1.63.0"\` in Cargo.toml)', 2);
      }
      `,
    ),
  },

  // 100. config_key — Vitest v3 test.deps.inline -> test.server.deps.inline in vitest.config.json
  {
    id: "100-vitest-v3-server-deps-inline-config",
    company: "Vitest",
    sdk: "vitest",
    title: "Move test.deps.inline to test.server.deps.inline in vitest.config.json for Vitest v3",
    room: "cli:vitest",
    docUrl: "https://vitest.dev/guide/migration.html",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.0.0",
    errorMessage:
      "VitestConfigError: test.deps.inline was removed in Vitest v3; move inline dependencies to test.server.deps.inline in vitest.config.json",
    staleDocsContext: [
      "// Vitest v1/v2 Config Inline Dependencies:",
      '{ "test": { "deps": { "inline": ["@acme/ui"] } } }',
    ].join("\n"),
    kind: "config_key",
    fix: {
      file: "vitest.config.json",
      from: "test.deps.inline",
      to: "test.server.deps.inline",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `vitest.config.json` for Vitest v3 where `test.deps.inline` fails configuration schema validation.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-100", type: "module", devDependencies: { vitest: "^3.0.0" } },
        null,
        2,
      ),
      "vitest.config.json": JSON.stringify(
        {
          test: {
            environment: "node",
            deps: {
              inline: ["@acme/ui"],
            },
          },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "vitest.config.json",
      `
      const cfg = JSON.parse(text);
      const hasOld = Boolean(cfg?.test?.deps && "inline" in cfg.test.deps);
      const newInline = cfg?.test?.server?.deps?.inline;
      const hasNew = Array.isArray(newInline) && newInline.includes("@acme/ui");
      if (hasOld || !hasNew) {
        fail("VitestConfigError: test.deps.inline was removed in Vitest v3; move inline dependencies to test.server.deps.inline in vitest.config.json", 2);
      }
      `,
    ),
  },
];
