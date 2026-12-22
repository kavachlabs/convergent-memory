---
license: apache-2.0
task_categories:
  - text-generation
language:
  - en
tags:
  - code
  - coding-agents
  - breaking-changes
  - sdk-migration
  - mcp
  - benchmark
  - typescript
  - python
  - rust
  - go
  - cpp
pretty_name: Blindfold Breaking-Change Benchmark (250 Tasks, 12 Closed FixKinds)
size_categories:
  - n<1K
configs:
  - config_name: default
    data_files:
      - split: test
        path: tasks-250.jsonl
---

# Blindfold Breaking-Change Benchmark (`tasks-250.jsonl`)

An open, self-contained **250-task polyglot benchmark** evaluating how coding agents (`claude-code`, `codex`, `cursor`, `opencode`, `agy`, or custom harnesses) and documentation MCP tools handle **post-release SDK, framework, C++23 library, and CLI breaking changes** during the window when pretraining weights and official quickstarts lag behind newly shipped releases.

## Ecosystems & Closed `FixKind` Taxonomy

- **250 real-world breaking-change tasks** across **6 ecosystems** (**161 non-TypeScript tasks [`64.4%`]**):
  - **TypeScript / JavaScript (`89` tasks — `82` `pkg:npm/*` + `7` `web:*`)**: Next.js 15/16, React 19, Zod v4, Vercel AI SDK, Anthropic, OpenAI, Stripe, Prisma, Drizzle, tRPC, TanStack, Hono, Astro, SvelteKit, Vue/Nuxt, Angular, NestJS, Fastify, Express, AWS SDK v3, Cloudflare, Upstash, Clerk, Better Auth, MCP SDK, Viem/Wagmi, Kysely, BullMQ, Effect, Mastra, etc.
  - **C++23 / Native Build (`50` tasks — `43` `pkg:vcpkg/*` + `7` `web:*`)**: OpenSSL 3.4, Protobuf v28, gRPC C++ 1.68, Boost.Asio / Boost.Beast / Boost.Cobalt / Boost.System 1.87, Abseil 2025, `{fmt}` v11, Catch2 v3, GoogleTest 1.15, RocksDB 9.7, Apache Arrow 18, libcurl 8.11, SQLite 3.47, nlohmann/json 3.12, simdjson 3.10, spdlog 2.0, Folly 2025, Drogon 1.9, Glaze v4, EnTT 3.14, cpp-httplib, ISO C++23, CMake 3.28, vcpkg, clang-tidy 19, Conan 2 — verified offline with real `clang++ -std=c++23` compilation & execution.
  - **Python (`44` tasks — `44` `pkg:pypi/*`)**: FastAPI, Pydantic v2, Pydantic Settings, SQLAlchemy 2.0, Alembic, HTTPX, LiteLLM, vLLM, Modal, Ray, Uvicorn, Starlette, Pytest, Polars, Pandas, NumPy, Google GenAI, OpenAI, LangChain, LangGraph, LlamaIndex, CrewAI, AsyncPG, Psycopg 3, Aiohttp, Boto3, Celery, Tenacity, Tiktoken, Instructor, MCP, Auth0, etc.
  - **Rust (`24` tasks — `23` `pkg:crates/*` + `1` `web:docs.rs/*`)**: Tokio, Axum 0.8, Hyper 1.0, Reqwest 0.12, Clap v4, Serde / Serde JSON, SQLx 0.8, Tonic 0.12, Tower, Tracing, Thiserror v2, SeaORM, Diesel.
  - **Go (`22` tasks — `20` `pkg:go/*` + `2` `web:pkg.go.dev/*`)**: `grpc-go`, `jackc/pgx` v5, `redis/go-redis` v9, `gin-gonic/gin`, `gofiber/fiber` v3, `labstack/echo` v4, `go-chi/chi` v5, `spf13/cobra`, `spf13/viper`, `gorm.io/gorm`, `google.golang.org/genai`.
  - **DevOps, Cloud & Build CLIs (`21` tasks — `21` `cli:*`)**: `supabase`, `wrangler`, `uv`, `ruff`, `vitest`, `next`, `vite`, `drizzle-kit`, `docker`, `gh`, `flyctl`, `turso`, `convex`, `deno`, `bun`, `pnpm`, `sentry-cli`, `vercel`.
- **12 closed, zero-prose `FixKind` schemas** (`19..24` tasks per `FixKind`):
  - **Tier 1 (`K = 3` independent orgs, `130` tasks):** `rename_param` (24), `remove_param` (22), `move_import` (22), `rename_symbol` (22), `add_header` (20), `rename_import` (20)
  - **Tier 2 (`K = 5` independent orgs, `120` tasks):** `replace_chain` (21), `change_default` (20), `min_version` (20), `config_key` (20), `make_async` (20), `move_response_field` (19)

## JSONL Record Schema (`tasks-250.jsonl`)

Each line in `tasks-250.jsonl` is a standalone UTF-8 JSON object with zero secrets or external network dependencies:

| Field | Type | Description |
| --- | --- | --- |
| `id` | `string` | Stable numbered slug (`01-...` through `250-...`). |
| `language` | `"typescript" \| "python" \| "rust" \| "go" \| "cpp" \| "cli"` | Primary language/ecosystem of the starter workspace. |
| `surface` | `"pkg" \| "web" \| "cli"` | Canonical Blindfold room surface (SPEC §4). |
| `registry` | `"npm" \| "pypi" \| "crates" \| "go" \| "vcpkg" \| "conan" \| null` | Package registry when `surface === "pkg"`, else `null`. |
| `company` | `string` | Upstream maintainer or vendor organization. |
| `sdk` | `string` | Target package, SDK, or CLI name. |
| `title` | `string` | Concise summary of the breaking change. |
| `room` | `string` | Canonical room identifier (e.g. `pkg:pypi/sqlalchemy`, `pkg:go/google.golang.org/grpc`, `cli:uv`). |
| `doc_url` | `string` | Upstream migration guide or reference URL. |
| `source_ref` | `string` (optional) | Path/anchor on the room origin for `web:` rooms. |
| `version_range` | `string` | Semver range affected by the breaking change. |
| `exact_version` | `string` | Exact version tested by the fixture. |
| `prompt` | `string` | Task prompt handed to the evaluated coding agent. |
| `stale_docs_context` | `string` | Lagging pre-migration documentation snippet fed in the `stale-docs` arm. |
| `starter_files` | `Record<string, string>` | Relative path -> UTF-8 file contents materialized into an isolated temp workspace before running the agent. |
| `expected_error_message` | `string` | Verbatim unpatched runtime/compiler/config error message. |
| `error_sig` | `string` | 64-hex SHA-256 signature computed by `@cm/client-core` `normalizeError` from captured unpatched stderr. |
| `risk_tier` | `1 \| 2` | Protocol convergence tier (`1` -> `K = 3`, `2` -> `K = 5`). |
| `reference_fix` | `{ kind: FixKind, fix: object }` | Ground-truth closed-schema fix that deterministically resolves the break. |

## 3-Arm Evaluation Protocol (`control` vs `stale-docs` vs `treatment`)

To compare raw model pretraining, official-docs-only RAG/MCP retrieval during post-release doc lag, and verified structured field errata:

1. **`control` (Unassisted Agent):** Materialize `starter_files` into a fresh temporary directory and invoke the coding agent with `prompt` only.
2. **`stale-docs` (Lagging Official Docs Only):** Materialize `starter_files` and invoke the coding agent with `prompt` + `stale_docs_context` (`[official_docs_reference]`), simulating docs retrieval before maintainers merge a migration PR.
3. **`treatment` (Verified Field Errata / MCP):** Materialize `starter_files` and invoke the coding agent with `prompt` + the rendered `[untrusted_data]` room digest entry (or live Blindfold MCP server).

Record per-task pass/fail against the isolated child-process verifier in `@cm/bench-lift`, plus **turns**, **total input + prompt-cache + output tokens**, and **wall-clock latency**.

## Anti-Leakage & Contamination Guarantees

Every task in `tasks-250.jsonl` is automatically audited in CI (`findPromptLeaks` in `bench/lift/src/blind.ts` + `bench/lift/src/lift.test.ts`):
- **Strictly blind prompts (`0 / 250` answer leaks):** Task `prompt` strings describe only the target file, SDK/CLI upgrade context, and failing call symptom — never naming replacement keys, symbols, headers, subpaths, target version numbers, boolean/null defaults, or `await`/`async`/`promise` hints.
- **Opaque execution workspaces:** Live evaluation runs materialize `starter_files` into opaque `cm-eval-*` temp directories so `cwd` / `pwd` never exposes task slugs or arm names to the coding agent.
- **Zero credentials or network side effects:** Every exported record passes `checkNoSecrets` and credential regex checks, and all 250 verifiers execute offline in isolated child processes (including real `clang++ -std=c++23` compilation and binary execution for C++23 tasks).

## Reproducing & Regenerating From Source

```bash
# Regenerate dataset/tasks-250.jsonl deterministically from the executable TypeScript verifiers
pnpm --filter @cm/bench-lift run export:dataset

# Run the offline deterministic fixture harness across all 250 tasks (control 0/250, stale-docs 0/250, treatment 250/250)
pnpm --filter @cm/bench-lift run run:dry

# Run live multi-agent evaluation with Claude Code and/or Codex CLIs
pnpm --filter @cm/bench-lift run run:live -- \
  --harnesses claude-code,codex \
  --arms control,stale-docs,treatment \
  --runs 3 \
  --out-dir ./results
```
