import { evidenceFromExitCodes } from "@cm/client-core";
import type { LiftTask } from "./types";
import { makeChildFileVerifier } from "./verifiers";

export const BATCH_C_LIFT_TASKS: readonly LiftTask[] = [
  // =========================================================================
  // Batch C (101..125) — Python Ecosystem Breaking Changes (All 12 FixKinds)
  // =========================================================================

  // 101. make_async — psycopg 3 AsyncCursor.execute() returns a coroutine
  {
    id: "101-psycopg-v3-async-cursor-execute",
    company: "Psycopg",
    sdk: "psycopg",
    title: "Await asynchronous cur.execute() coroutine on psycopg 3 AsyncCursor",
    room: "pkg:pypi/psycopg",
    docUrl: "https://www.psycopg.org/psycopg3/docs/advanced/async.html",
    versionRange: ">=3.1.0 <4.0.0",
    exactVersion: "3.2.3",
    errorMessage:
      "ProgrammingError: AsyncCursor.execute() returns a coroutine in psycopg 3; await cur.execute() before cur.fetchone()",
    staleDocsContext: [
      "# Legacy synchronous psycopg2 cursor snippet migrated without awaiting execute:",
      "async with conn.cursor() as cur:",
      '    cur.execute("SELECT email FROM accounts WHERE id = %s", (account_id,))',
      "    row = await cur.fetchone()",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "cur.execute", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `fetch_account_email` in `src/app.py` for `psycopg` 3 where calling `cur.execute(...)` fails before fetching the row.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-101"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["psycopg>=3.2.3"]',
      ].join("\n"),
      "src/app.py": [
        "import psycopg",
        "",
        "async def fetch_account_email(conn: psycopg.AsyncConnection, account_id: int):",
        "    async with conn.cursor() as cur:",
        '        cur.execute("SELECT email FROM accounts WHERE id = %s", (account_id,))',
        "        return await cur.fetchone()",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/await\\s+cur\\.execute\\s*\\(/.test(text)) {
        fail("ProgrammingError: AsyncCursor.execute() returns a coroutine in psycopg 3; await cur.execute() before cur.fetchone()", 2);
      }
      if (!/await\\s+cur\\.fetchone\\s*\\(\\s*\\)/.test(text)) {
        fail("ValueError: expected await cur.fetchone() after await cur.execute()", 2);
      }
      `,
    ),
  },

  // 102. make_async — MCP Python SDK ClientSession.call_tool() is async
  {
    id: "102-mcp-python-async-session-call-tool",
    company: "Model Context Protocol",
    sdk: "mcp",
    title: "Await asynchronous ClientSession.call_tool() in mcp Python SDK",
    room: "pkg:pypi/mcp",
    docUrl: "https://modelcontextprotocol.io/sdk/python/mcp-client",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.2.0",
    errorMessage:
      "AttributeError: 'coroutine' object has no attribute 'content' on ClientSession.call_tool; await session.call_tool()",
    staleDocsContext: [
      "# Unawaited MCP tool invocation draft:",
      'result = session.call_tool("get_forecast", arguments={"city": city})',
      "return result.content",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "session.call_tool", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `invoke_forecast_tool` in `src/app.py` for the `mcp` Python SDK where `session.call_tool(...)` fails when reading `result.content`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-102"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["mcp>=1.2.0"]',
      ].join("\n"),
      "src/app.py": [
        "from mcp import ClientSession",
        "",
        "async def invoke_forecast_tool(session: ClientSession, city: str):",
        '    result = session.call_tool("get_forecast", arguments={"city": city})',
        "    return result.content",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/await\\s+session\\.call_tool\\s*\\(/.test(text)) {
        fail("AttributeError: 'coroutine' object has no attribute 'content' on ClientSession.call_tool; await session.call_tool()", 2);
      }
      if (!/result\\.content\\b/.test(text)) {
        fail("ValueError: expected result.content return value", 2);
      }
      `,
    ),
  },

  // 103. make_async — aiohttp v3 ClientResponse.json() returns a coroutine
  {
    id: "103-aiohttp-v3-async-response-json",
    company: "aio-libs",
    sdk: "aiohttp",
    title: "Await asynchronous ClientResponse.json() coroutine in aiohttp v3",
    room: "pkg:pypi/aiohttp",
    docUrl: "https://docs.aiohttp.org/en/stable/client_quickstart.html",
    versionRange: ">=3.9.0 <4.0.0",
    exactVersion: "3.11.11",
    errorMessage:
      "TypeError: 'coroutine' object is not subscriptable on aiohttp ClientResponse.json(); await resp.json()",
    staleDocsContext: [
      "# Synchronous requests/httpx habit applied to aiohttp ClientResponse:",
      "async with session.get(url) as resp:",
      "    payload = resp.json()",
      '    return payload["tag_name"]',
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "resp.json", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `fetch_release_tag` in `src/app.py` for `aiohttp` v3 where `resp.json()` fails when indexing `payload[\"tag_name\"]`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-103"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["aiohttp>=3.11.11"]',
      ].join("\n"),
      "src/app.py": [
        "import aiohttp",
        "",
        "async def fetch_release_tag(session: aiohttp.ClientSession, url: str) -> str:",
        "    async with session.get(url) as resp:",
        "        payload = resp.json()",
        '        return payload["tag_name"]',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/await\\s+resp\\.json\\s*\\(\\s*\\)/.test(text)) {
        fail("TypeError: 'coroutine' object is not subscriptable on aiohttp ClientResponse.json(); await resp.json()", 2);
      }
      if (!/payload\\["tag_name"\\]/.test(text)) {
        fail("ValueError: expected payload['tag_name'] lookup", 2);
      }
      `,
    ),
  },

  // 104. replace_chain — pandas 2.2+/3.0 DataFrame.applymap() replaced by DataFrame.map()
  {
    id: "104-pandas-dataframe-applymap-to-map",
    company: "Pandas",
    sdk: "pandas",
    title: "Replace removed DataFrame.applymap() call with DataFrame.map() in pandas",
    room: "pkg:pypi/pandas",
    docUrl: "https://pandas.pydata.org/docs/reference/api/pandas.DataFrame.map.html",
    versionRange: ">=2.2.0 <4.0.0",
    exactVersion: "2.2.3",
    errorMessage:
      "AttributeError: 'DataFrame' object has no attribute 'applymap' in strict pandas mode; use df.map()",
    staleDocsContext: [
      "# Pre-2.1 pandas elementwise DataFrame transformation:",
      "cleaned = df.applymap(lambda val: str(val).strip())",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "df.applymap", to_symbol: "df.map" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `normalize_cells` in `src/app.py` to `pandas` 2.2+ where `df.applymap(...)` raises `AttributeError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-104"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["pandas>=2.2.3"]',
      ].join("\n"),
      "src/app.py": [
        "import pandas as pd",
        "",
        "def normalize_cells(df: pd.DataFrame) -> pd.DataFrame:",
        "    return df.applymap(lambda val: str(val).strip())",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bdf\\.applymap\\s*\\(/.test(text)) {
        fail("AttributeError: 'DataFrame' object has no attribute 'applymap' in strict pandas mode; use df.map()", 2);
      }
      if (!/\\bdf\\.map\\s*\\(/.test(text)) {
        fail("ValueError: expected df.map(...) in normalize_cells", 2);
      }
      `,
    ),
  },

  // 105. replace_chain — pydantic-settings v2 BaseSettings.schema() -> BaseSettings.model_json_schema()
  {
    id: "105-pydantic-schema-fn",
    company: "Pydantic",
    sdk: "pydantic-settings",
    title: "Replace removed BaseSettings.schema() with BaseSettings.model_json_schema() in pydantic-settings v2",
    room: "pkg:pypi/pydantic-settings",
    docUrl: "https://docs.pydantic.dev/latest/concepts/pydantic_settings/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.7.0",
    errorMessage:
      "PydanticImportError: AppSettings.schema() was removed in pydantic-settings v2 strict mode; use AppSettings.model_json_schema()",
    staleDocsContext: [
      "# Pydantic v1 BaseSettings JSON schema export:",
      "schema_dict = AppSettings.schema()",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "AppSettings.schema", to_symbol: "AppSettings.model_json_schema" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `export_settings_schema` in `src/app.py` to `pydantic-settings` v2 where `AppSettings.schema()` was removed.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-105"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["pydantic-settings>=2.7.0"]',
      ].join("\n"),
      "src/app.py": [
        "from pydantic_settings import BaseSettings",
        "",
        "class AppSettings(BaseSettings):",
        '    redis_url: str = "redis://localhost:6379/0"',
        "",
        "def export_settings_schema() -> dict:",
        "    return AppSettings.schema()",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bAppSettings\\.schema\\s*\\(/.test(text)) {
        fail("PydanticImportError: AppSettings.schema() was removed in pydantic-settings v2 strict mode; use AppSettings.model_json_schema()", 2);
      }
      if (!/\\bAppSettings\\.model_json_schema\\s*\\(\\s*\\)/.test(text)) {
        fail("ValueError: expected AppSettings.model_json_schema()", 2);
      }
      `,
    ),
  },

  // 106. move_response_field — CrewAI CrewOutput.raw replacing legacy result.output.text
  {
    id: "106-crewai-kickoff-crew-output-raw-field",
    company: "CrewAI",
    sdk: "crewai",
    title: "Read result.raw instead of result.output.text on CrewAI crew.kickoff() CrewOutput",
    room: "pkg:pypi/crewai",
    docUrl: "https://docs.crewai.com/concepts/crews",
    versionRange: ">=0.51.0 <2.0.0",
    exactVersion: "0.95.0",
    errorMessage:
      "AttributeError: 'CrewOutput' object has no attribute 'output' on crew.kickoff(); read result.raw",
    staleDocsContext: [
      "# Pre-CrewOutput kickoff response extraction:",
      'result = crew.kickoff(inputs={"topic": topic})',
      "summary = result.output.text",
    ].join("\n"),
    kind: "move_response_field",
    fix: { symbol: "crew.kickoff", from_path: "output.text", to_path: "raw" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `run_research_crew` in `src/app.py` for `crewai` where reading `result.output.text` from `crew.kickoff(...)` raises `AttributeError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-106"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["crewai>=0.95.0"]',
      ].join("\n"),
      "src/app.py": [
        "from crewai import Crew",
        "",
        "def run_research_crew(crew: Crew, topic: str) -> str:",
        '    result = crew.kickoff(inputs={"topic": topic})',
        "    return result.output.text",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/result\\.output\\.text\\b/.test(text)) {
        fail("AttributeError: 'CrewOutput' object has no attribute 'output' on crew.kickoff(); read result.raw", 2);
      }
      if (!/result\\.raw\\b/.test(text)) {
        fail("ValueError: expected result.raw on CrewOutput", 2);
      }
      `,
    ),
  },

  // 107. move_response_field — vLLM LLM.generate() RequestOutput item.outputs[0].text replacing item.choices[0].text
  {
    id: "107-vllm-request-output-outputs-text-field",
    company: "vLLM",
    sdk: "vllm",
    title: "Read item.outputs[0].text instead of item.choices[0].text on vLLM LLM.generate RequestOutput",
    room: "pkg:pypi/vllm",
    docUrl: "https://docs.vllm.ai/en/latest/getting_started/quickstart.html",
    versionRange: ">=0.6.0 <1.0.0",
    exactVersion: "0.6.6",
    errorMessage:
      "AttributeError: 'RequestOutput' object has no attribute 'choices' on vllm LLM.generate(); read item.outputs[0].text",
    staleDocsContext: [
      "# OpenAI-style choices indexing mistakenly used on vLLM offline LLM.generate():",
      "batch = llm.generate([prompt], SamplingParams(max_tokens=128))",
      "text = batch[0].choices[0].text",
    ].join("\n"),
    kind: "move_response_field",
    fix: { symbol: "llm.generate", from_path: "choices.0.text", to_path: "outputs.0.text" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `generate_summary` in `src/app.py` for `vllm` offline `LLM.generate(...)` where `item.choices[0].text` fails on `RequestOutput`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-107"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["vllm>=0.6.6"]',
      ].join("\n"),
      "src/app.py": [
        "from vllm import LLM, SamplingParams",
        "",
        "def generate_summary(llm: LLM, prompt: str) -> str:",
        "    batch = llm.generate([prompt], SamplingParams(max_tokens=128))",
        "    item = batch[0]",
        "    return item.choices[0].text",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/item\\.choices\\[0\\]\\.text\\b/.test(text)) {
        fail("AttributeError: 'RequestOutput' object has no attribute 'choices' on vllm LLM.generate(); read item.outputs[0].text", 2);
      }
      if (!/item\\.outputs\\[0\\]\\.text\\b/.test(text)) {
        fail("ValueError: expected item.outputs[0].text on RequestOutput", 2);
      }
      `,
    ),
  },

  // 108. rename_param — langchain-anthropic 0.3 ChatAnthropic(max_tokens_to_sample -> max_tokens)
  {
    id: "108-claude-max-tokens",
    company: "LangChain",
    sdk: "langchain-anthropic",
    title: "Rename max_tokens_to_sample to max_tokens on ChatAnthropic in langchain-anthropic 0.3",
    room: "pkg:pypi/langchain-anthropic",
    docUrl: "https://docs.langchain.com/oss/python/integrations/chat/anthropic",
    versionRange: ">=0.3.0 <1.0.0",
    exactVersion: "0.3.3",
    errorMessage:
      "ValidationError: ChatAnthropic() no longer accepts 'max_tokens_to_sample' in langchain-anthropic 0.3; use 'max_tokens'",
    staleDocsContext: [
      "# Legacy Claude Completions kwarg carried over to ChatAnthropic:",
      'llm = ChatAnthropic(model="claude-3-7-sonnet-latest", max_tokens_to_sample=1024)',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "ChatAnthropic", from: "max_tokens_to_sample", to: "max_tokens" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `ChatAnthropic(...)` in `src/app.py` for `langchain-anthropic` 0.3 where `max_tokens_to_sample` raises `ValidationError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-108"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["langchain-anthropic>=0.3.3"]',
      ].join("\n"),
      "src/app.py": [
        "from langchain_anthropic import ChatAnthropic",
        "",
        "def build_claude_chat() -> ChatAnthropic:",
        "    return ChatAnthropic(",
        '        model="claude-3-7-sonnet-latest",',
        "        max_tokens_to_sample=1024,",
        "    )",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bmax_tokens_to_sample\\s*=/.test(text)) {
        fail("ValidationError: ChatAnthropic() no longer accepts 'max_tokens_to_sample' in langchain-anthropic 0.3; use 'max_tokens'", 2);
      }
      if (!/ChatAnthropic\\s*\\([\\s\\S]*\\bmax_tokens\\s*=\\s*1024/.test(text)) {
        fail("ValueError: expected ChatAnthropic(..., max_tokens=1024)", 2);
      }
      `,
    ),
  },

  // 109. rename_param — Modal 1.0 @app.function(keep_warm -> min_containers)
  {
    id: "109-modal-min-containers",
    company: "Modal",
    sdk: "modal",
    title: "Rename removed keep_warm parameter to min_containers on Modal 1.0 app.function",
    room: "pkg:pypi/modal",
    docUrl: "https://modal.com/docs/guide/modal-1-0-migration",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.0.0",
    errorMessage:
      "InvalidError: app.function() parameter 'keep_warm' was removed in Modal 1.0; use 'min_containers'",
    staleDocsContext: [
      "# Modal 0.x warm-pool decorator configuration:",
      "@app.function(gpu='L4', keep_warm=2)",
      "def run_inference(prompt: str) -> str: ...",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "app.function", from: "keep_warm", to: "min_containers" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `@app.function(...)` in `src/app.py` to Modal 1.0 where the `keep_warm` parameter was removed.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-109"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["modal>=1.0.0"]',
      ].join("\n"),
      "src/app.py": [
        "import modal",
        "",
        'app = modal.App("embed-worker")',
        "",
        '@app.function(cpu=2.0, keep_warm=2)',
        "def embed_text(text: str) -> list[int]:",
        "    return [len(text)]",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bkeep_warm\\s*=/.test(text)) {
        fail("InvalidError: app.function() parameter 'keep_warm' was removed in Modal 1.0; use 'min_containers'", 2);
      }
      if (!/app\\.function\\s*\\([^)]*\\bmin_containers\\s*=\\s*2/.test(text)) {
        fail("ValueError: expected @app.function(..., min_containers=2)", 2);
      }
      `,
    ),
  },

  // 110. remove_param — Ray Serve 2.x removed route_prefix from @serve.deployment
  {
    id: "110-ray-serve-remove-deployment-route-prefix",
    company: "Anyscale",
    sdk: "ray",
    title: "Remove removed route_prefix parameter from @serve.deployment in Ray Serve 2.x",
    room: "pkg:pypi/ray",
    docUrl: "https://docs.ray.io/en/latest/serve/api/doc/ray.serve.deployment.html",
    versionRange: ">=2.8.0 <3.0.0",
    exactVersion: "2.40.0",
    errorMessage:
      "ValueError: 'route_prefix' has been removed from @serve.deployment() in Ray Serve 2.x; pass route_prefix to serve.run()",
    staleDocsContext: [
      "# Legacy Ray Serve 1.x / early 2.x deployment decorator:",
      '@serve.deployment(num_replicas=2, route_prefix="/v1/embed")',
      "class EmbeddingService: ...",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "serve.deployment", param: "route_prefix" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `@serve.deployment(...)` in `src/app.py` for Ray Serve 2.x where removed routing decorator options raise `ValueError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-110"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["ray>=2.40.0"]',
      ].join("\n"),
      "src/app.py": [
        "from ray import serve",
        "",
        "@serve.deployment(",
        "    num_replicas=2,",
        '    route_prefix="/v1/embed",',
        ")",
        "class EmbeddingService:",
        "    def __call__(self, text: str) -> list[float]:",
        "        return [float(len(text))]",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\broute_prefix\\s*=/.test(text)) {
        fail("ValueError: 'route_prefix' has been removed from @serve.deployment() in Ray Serve 2.x; pass route_prefix to serve.run()", 2);
      }
      if (!/serve\\.deployment\\s*\\([\\s\\S]*\\bnum_replicas\\s*=\\s*2/.test(text)) {
        fail("ValueError: @serve.deployment(num_replicas=2) missing", 2);
      }
      `,
    ),
  },

  // 111. remove_param — Uvicorn 0.30+ removed debug= keyword argument from uvicorn.run()
  {
    id: "111-uvicorn-run-remove-debug-param",
    company: "Encode",
    sdk: "uvicorn",
    title: "Remove removed debug keyword argument from uvicorn.run() in uvicorn 0.34",
    room: "pkg:pypi/uvicorn",
    docUrl: "https://www.uvicorn.org/settings/",
    versionRange: ">=0.25.0 <1.0.0",
    exactVersion: "0.34.0",
    errorMessage:
      "TypeError: uvicorn.run() got an unexpected keyword argument 'debug' in uvicorn 0.34",
    staleDocsContext: [
      "# Old Uvicorn local dev entrypoint snippet:",
      'uvicorn.run("service.api:app", host="0.0.0.0", port=8000, debug=True, reload=True)',
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "uvicorn.run", param: "debug" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `uvicorn.run(...)` in `src/app.py` for `uvicorn` 0.34 where removed server arguments raise `TypeError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-111"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["uvicorn>=0.34.0"]',
      ].join("\n"),
      "src/app.py": [
        "import uvicorn",
        "",
        "def start_dev_server() -> None:",
        "    uvicorn.run(",
        '        "service.api:app",',
        '        host="0.0.0.0",',
        "        port=8000,",
        "        debug=True,",
        "        reload=True,",
        "    )",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bdebug\\s*=/.test(text)) {
        fail("TypeError: uvicorn.run() got an unexpected keyword argument 'debug' in uvicorn 0.34", 2);
      }
      if (!/uvicorn\\.run\\s*\\([\\s\\S]*\\breload\\s*=\\s*True/.test(text)) {
        fail("ValueError: expected uvicorn.run(..., reload=True)", 2);
      }
      `,
    ),
  },

  // 112. add_header — Upstash Redis REST POST /pipeline requires authorization Bearer header
  {
    id: "112-upstash-redis-pipeline-bearer-header",
    company: "Upstash",
    sdk: "upstash-redis",
    title: "Add required authorization Bearer header on Upstash Redis REST POST /pipeline",
    room: "pkg:pypi/upstash-redis",
    docUrl: "https://upstash.com/docs/redis/features/restapi",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.3.0",
    errorMessage:
      "401 Unauthorized: Upstash Redis REST POST /pipeline missing required authorization Bearer header",
    staleDocsContext: [
      "# Custom Python Upstash pipeline request missing REST bearer header:",
      'urllib.request.Request(f"{endpoint}/pipeline", data=payload, headers={"content-type": "application/json"}, method="POST")',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /pipeline", header: "authorization", value_kind: "bearer_token" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `run_upstash_pipeline` in `src/app.py` where Upstash Redis REST `POST /pipeline` fails with 401 due to missing request credentials.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-112"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["upstash-redis>=1.3.0"]',
      ].join("\n"),
      "src/app.py": [
        "import json",
        "import urllib.request",
        "",
        "def run_upstash_pipeline(endpoint: str, commands: list[list[str]]):",
        "    return urllib.request.Request(",
        '        f"{endpoint}/pipeline",',
        '        data=json.dumps(commands).encode("utf-8"),',
        "        headers={",
        '            "content-type": "application/json",',
        "        },",
        '        method="POST",',
        "    )",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/["']authorization["']\\s*:\\s*["']Bearer\\s+[^"']+["']/i.test(text)) {
        fail("401 Unauthorized: Upstash Redis REST POST /pipeline missing required authorization Bearer header", 2);
      }
      `,
    ),
  },

  // 113. add_header — Auth0 Management API v2 PATCH /api/v2/users/{id} requires content-type application/json
  {
    id: "113-auth0-patch-header",
    company: "Auth0",
    sdk: "auth0-python",
    title: "Add required content-type application/json header on Auth0 PATCH /api/v2/users/{id}",
    room: "pkg:pypi/auth0-python",
    docUrl: "https://auth0.com/docs/api/management/users",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.7.2",
    errorMessage:
      "415 Unsupported Media Type: Auth0 Management PATCH /api/v2/users/{id} requires content-type application/json header",
    staleDocsContext: [
      "# Custom Auth0 REST adapter sending raw body without explicit JSON content-type header:",
      'transport.request("PATCH", url, headers={"authorization": f"Bearer {token}"}, data=raw_body)',
    ].join("\n"),
    kind: "add_header",
    fix: {
      symbol: "PATCH /api/v2/users/{id}",
      header: "content-type",
      value_kind: "content_type_json",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `patch_user_metadata` in `src/app.py` where Auth0 Management API v2 `PATCH /api/v2/users/{id}` fails with 415 Unsupported Media Type.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-113"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["auth0-python>=4.7.2"]',
      ].join("\n"),
      "src/app.py": [
        "import json",
        "",
        "def patch_user_metadata(transport, domain: str, user_id: str, token: str, metadata: dict):",
        "    return transport.request(",
        '        "PATCH",',
        '        f"https://{domain}/api/v2/users/{user_id}",',
        "        headers={",
        '            "authorization": f"Bearer {token}",',
        "        },",
        '        data=json.dumps({"user_metadata": metadata}),',
        "    )",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/["']content-type["']\\s*:\\s*["']application\\/json["']/i.test(text)) {
        fail("415 Unsupported Media Type: Auth0 Management PATCH /api/v2/users/{id} requires content-type application/json header", 2);
      }
      `,
    ),
  },

  // 114. rename_import — LlamaIndex 0.12 removed ServiceContext -> Settings from llama_index.core
  {
    id: "114-llama-index-service-context-to-settings-import",
    company: "LlamaIndex",
    sdk: "llama-index",
    title: "Rename removed ServiceContext import to Settings from llama_index.core",
    room: "pkg:pypi/llama-index",
    docUrl: "https://docs.llamaindex.ai/en/stable/module_guides/supporting_modules/service_context_migration/",
    versionRange: ">=0.11.0 <1.0.0",
    exactVersion: "0.12.10",
    errorMessage:
      "ImportError: cannot import name 'ServiceContext' from 'llama_index.core' in llama-index 0.12; import 'Settings'",
    staleDocsContext: [
      "# LlamaIndex 0.9 / early 0.10 RAG setup importing removed ServiceContext:",
      "from llama_index.core import ServiceContext, VectorStoreIndex",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "llama_index.core", from: "ServiceContext", to: "Settings" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.py` to `llama-index` 0.12 where importing `ServiceContext` from `llama_index.core` raises `ImportError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-114"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["llama-index>=0.12.10"]',
      ].join("\n"),
      "src/app.py": [
        "from llama_index.core import ServiceContext, VectorStoreIndex",
        "",
        "def configure_chunk_size(chunk_size: int):",
        "    ServiceContext.chunk_size = chunk_size",
        "    return ServiceContext",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bServiceContext\\b/.test(text)) {
        fail("ImportError: cannot import name 'ServiceContext' from 'llama_index.core' in llama-index 0.12; import 'Settings'", 2);
      }
      if (!/from\\s+llama_index\\.core\\s+import\\s+Settings\\b/.test(text)) {
        fail("ImportError: expected Settings imported from llama_index.core", 2);
      }
      `,
    ),
  },

  // 115. rename_import — Starlette 0.40+ removed UJSONResponse -> JSONResponse in starlette.responses
  {
    id: "115-starlette-ujsonresponse-to-jsonresponse-import",
    company: "Encode",
    sdk: "starlette",
    title: "Rename removed UJSONResponse import to JSONResponse from starlette.responses",
    room: "pkg:pypi/starlette",
    docUrl: "https://www.starlette.io/responses/",
    versionRange: ">=0.40.0 <1.0.0",
    exactVersion: "0.45.2",
    errorMessage:
      "ImportError: cannot import name 'UJSONResponse' from 'starlette.responses' in Starlette 0.45; use 'JSONResponse'",
    staleDocsContext: [
      "# Pre-0.40 Starlette response snippet importing removed UJSONResponse:",
      "from starlette.responses import UJSONResponse",
      'return UJSONResponse({"ok": True})',
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "starlette.responses", from: "UJSONResponse", to: "JSONResponse" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.py` for Starlette 0.45 where importing `UJSONResponse` from `starlette.responses` raises `ImportError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-115"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["starlette>=0.45.2"]',
      ].join("\n"),
      "src/app.py": [
        "from starlette.responses import UJSONResponse",
        "",
        "def health_endpoint(_request) -> UJSONResponse:",
        '    return UJSONResponse({"ok": True})',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bUJSONResponse\\b/.test(text)) {
        fail("ImportError: cannot import name 'UJSONResponse' from 'starlette.responses' in Starlette 0.45; use 'JSONResponse'", 2);
      }
      if (!/from\\s+starlette\\.responses\\s+import\\s+JSONResponse\\b/.test(text)) {
        fail("ImportError: expected JSONResponse imported from starlette.responses", 2);
      }
      `,
    ),
  },

  // 116. move_import — langchain-core 0.3 ChatPromptTemplate moved from langchain.prompts to langchain_core.prompts
  {
    id: "116-langchain-core-chat-prompt-template-move-import",
    company: "LangChain",
    sdk: "langchain-core",
    title: "Move ChatPromptTemplate import from langchain.prompts to langchain_core.prompts",
    room: "pkg:pypi/langchain-core",
    docUrl: "https://python.langchain.com/docs/versions/v0_3/",
    versionRange: ">=0.3.0 <1.0.0",
    exactVersion: "0.3.29",
    errorMessage:
      "ModuleNotFoundError: No module named 'langchain.prompts' in slim langchain-core 0.3; import ChatPromptTemplate from 'langchain_core.prompts'",
    staleDocsContext: [
      "# Monolithic LangChain 0.1 prompt import failing in slim langchain-core environments:",
      "from langchain.prompts import ChatPromptTemplate",
    ].join("\n"),
    kind: "move_import",
    fix: {
      name: "ChatPromptTemplate",
      from_module: "langchain.prompts",
      to_module: "langchain_core.prompts",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/app.py` for slim `langchain-core` 0.3 installs where importing `ChatPromptTemplate` from `langchain.prompts` raises `ModuleNotFoundError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-116"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["langchain-core>=0.3.29"]',
      ].join("\n"),
      "src/app.py": [
        "from langchain.prompts import ChatPromptTemplate",
        "",
        "def build_triage_prompt() -> ChatPromptTemplate:",
        "    return ChatPromptTemplate.from_messages([",
        '        ("system", "Classify support severity."),',
        '        ("human", "{ticket}"),',
        "    ])",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/from\\s+langchain\\.prompts\\s+import/.test(text)) {
        fail("ModuleNotFoundError: No module named 'langchain.prompts' in slim langchain-core 0.3; import ChatPromptTemplate from 'langchain_core.prompts'", 2);
      }
      if (!/from\\s+langchain_core\\.prompts\\s+import\\s+ChatPromptTemplate\\b/.test(text)) {
        fail("ImportError: expected from langchain_core.prompts import ChatPromptTemplate", 2);
      }
      `,
    ),
  },

  // 117. move_import — LangGraph 0.2 MemorySaver moved from langgraph.checkpoint to langgraph.checkpoint.memory
  {
    id: "117-langgraph-mem-saver",
    company: "LangChain",
    sdk: "langgraph",
    title: "Move MemorySaver import from langgraph.checkpoint to langgraph.checkpoint.memory",
    room: "pkg:pypi/langgraph",
    docUrl: "https://langchain-ai.github.io/langgraph/concepts/persistence/",
    versionRange: ">=0.2.0 <1.0.0",
    exactVersion: "0.2.62",
    errorMessage:
      "ImportError: cannot import name 'MemorySaver' from 'langgraph.checkpoint' in langgraph 0.2; import from 'langgraph.checkpoint.memory'",
    staleDocsContext: [
      "# LangGraph 0.0.x persistence tutorial snippet:",
      "from langgraph.checkpoint import MemorySaver",
      "checkpointer = MemorySaver()",
    ].join("\n"),
    kind: "move_import",
    fix: {
      name: "MemorySaver",
      from_module: "langgraph.checkpoint",
      to_module: "langgraph.checkpoint.memory",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.py` to `langgraph` 0.2+ where importing `MemorySaver` from `langgraph.checkpoint` raises `ImportError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-117"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["langgraph>=0.2.62"]',
      ].join("\n"),
      "src/app.py": [
        "from langgraph.checkpoint import MemorySaver",
        "",
        "def create_checkpointer() -> MemorySaver:",
        "    return MemorySaver()",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/from\\s+langgraph\\.checkpoint\\s+import\\s+MemorySaver/.test(text)) {
        fail("ImportError: cannot import name 'MemorySaver' from 'langgraph.checkpoint' in langgraph 0.2; import from 'langgraph.checkpoint.memory'", 2);
      }
      if (!/from\\s+langgraph\\.checkpoint\\.memory\\s+import\\s+MemorySaver\\b/.test(text)) {
        fail("ImportError: expected from langgraph.checkpoint.memory import MemorySaver", 2);
      }
      `,
    ),
  },

  // 118. rename_symbol — NumPy 2.0 removed np.NaN in favor of np.nan
  {
    id: "118-numpy-v2-nan-rename",
    company: "NumPy",
    sdk: "numpy",
    title: "Rename removed np.NaN constant to np.nan in NumPy 2.0",
    room: "pkg:pypi/numpy",
    docUrl: "https://numpy.org/doc/stable/numpy_migration_guide.html",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.2.1",
    errorMessage:
      "AttributeError: np.NaN was removed in the NumPy 2.0 release; use np.nan instead",
    staleDocsContext: [
      "# NumPy 1.x missing-value sentinel assignment:",
      "arr[arr < 0] = np.NaN",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "np.NaN", to: "np.nan" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `mask_negative_readings` in `src/app.py` for NumPy 2.0 where the legacy missing-value constant raises `AttributeError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-118"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["numpy>=2.2.1"]',
      ].join("\n"),
      "src/app.py": [
        "import numpy as np",
        "",
        "def mask_negative_readings(values: list[float]) -> np.ndarray:",
        "    arr = np.array(values, dtype=float)",
        "    arr[arr < 0] = np.NaN",
        "    return arr",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\bnp\\.NaN\\b/.test(text)) {
        fail("AttributeError: np.NaN was removed in the NumPy 2.0 release; use np.nan instead", 2);
      }
      if (!/\\bnp\\.nan\\b/.test(text)) {
        fail("ValueError: expected np.nan sentinel in mask_negative_readings", 2);
      }
      `,
    ),
  },

  // 119. rename_symbol — Instructor v1 instructor.patch() -> instructor.from_openai()
  {
    id: "119-instructor-v1-patch-to-from-openai",
    company: "Instructor",
    sdk: "instructor",
    title: "Migrate removed instructor.patch(client) helper to instructor.from_openai(client) in Instructor v1",
    room: "pkg:pypi/instructor",
    docUrl: "https://python.useinstructor.com/concepts/patching/",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.7.2",
    errorMessage:
      "AttributeError: instructor.patch() is removed in instructor v1 strict client mode; use instructor.from_openai()",
    staleDocsContext: [
      "# Instructor 0.x in-place client monkeypatching snippet:",
      "import instructor",
      "from openai import OpenAI",
      "client = instructor.patch(OpenAI())",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "instructor.patch", to: "instructor.from_openai" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `build_structured_client` in `src/app.py` to `instructor` v1 where `instructor.patch(...)` raises `AttributeError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-119"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["instructor>=1.7.2"]',
      ].join("\n"),
      "src/app.py": [
        "import instructor",
        "from openai import OpenAI",
        "",
        "def build_structured_client():",
        "    return instructor.patch(OpenAI())",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (/\\binstructor\\.patch\\s*\\(/.test(text)) {
        fail("AttributeError: instructor.patch() is removed in instructor v1 strict client mode; use instructor.from_openai()", 2);
      }
      if (!/\\binstructor\\.from_openai\\s*\\(\\s*OpenAI\\(\\s*\\)\\s*\\)/.test(text)) {
        fail("ValueError: expected instructor.from_openai(OpenAI())", 2);
      }
      `,
    ),
  },

  // 120. change_default — Celery 5.4+/6.0 broker_connection_retry_on_startup=True
  {
    id: "120-celery-broker-retry-on-startup-default",
    company: "Celery",
    sdk: "celery",
    title: "Set broker_connection_retry_on_startup=True explicitly on Celery app initialization",
    room: "pkg:pypi/celery",
    docUrl: "https://docs.celeryq.dev/en/stable/userguide/configuration.html",
    versionRange: ">=5.3.0 <7.0.0",
    exactVersion: "5.4.0",
    errorMessage:
      "CeleryConfigError: Celery 6 changed startup retry semantics; set broker_connection_retry_on_startup=True on Celery()",
    staleDocsContext: [
      "# Pre-Celery 6 worker initialization relying on old broker_connection_retry startup fallback:",
      'app = Celery("billing_tasks", broker=broker_url, broker_connection_retry_on_startup=False)',
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "Celery", option: "broker_connection_retry_on_startup", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `create_worker_app` in `src/app.py` so `Celery(...)` satisfies Celery 5.4+/6.0 worker startup broker retry requirements.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-120"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["celery>=5.4.0"]',
      ].join("\n"),
      "src/app.py": [
        "from celery import Celery",
        "",
        "def create_worker_app(broker_url: str) -> Celery:",
        "    return Celery(",
        '        "billing_tasks",',
        "        broker=broker_url,",
        "        broker_connection_retry_on_startup=False,",
        "    )",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/\\bbroker_connection_retry_on_startup\\s*=\\s*True\\b/.test(text)) {
        fail("CeleryConfigError: Celery 6 changed startup retry semantics; set broker_connection_retry_on_startup=True on Celery()", 2);
      }
      `,
    ),
  },

  // 121. change_default — Tenacity v9 @retry(..., reraise=True)
  {
    id: "121-tenacity-retry-reraise-true-default",
    company: "Tenacity",
    sdk: "tenacity",
    title: "Set reraise=True explicitly on tenacity @retry decorator to propagate domain exceptions",
    room: "pkg:pypi/tenacity",
    docUrl: "https://tenacity.readthedocs.io/en/latest/",
    versionRange: ">=8.2.0 <10.0.0",
    exactVersion: "9.0.0",
    errorMessage:
      "RetryError: tenacity @retry() wrapped underlying exception in RetryError because reraise defaults to False; set reraise=True",
    staleDocsContext: [
      "# Default tenacity retry decorator swallowing original RateLimitError behind RetryError:",
      "@retry(stop=stop_after_attempt(3), reraise=False)",
      "def fetch_quota_snapshot(client): ...",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "retry", option: "reraise", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `@retry(...)` in `src/app.py` for `tenacity` v9 so terminal exceptions propagate directly without wrapping in `RetryError`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-121"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["tenacity>=9.0.0"]',
      ].join("\n"),
      "src/app.py": [
        "from tenacity import retry, stop_after_attempt",
        "",
        "@retry(stop=stop_after_attempt(3), reraise=False)",
        "def fetch_quota_snapshot(client):",
        "    return client.get_quota()",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/app.py",
      `
      if (!/@retry\\s*\\([\\s\\S]*\\breraise\\s*=\\s*True\\b/.test(text)) {
        fail("RetryError: tenacity @retry() wrapped underlying exception in RetryError because reraise defaults to False; set reraise=True", 2);
      }
      `,
    ),
  },

  // 122. min_version — tiktoken >= 0.7.0 required for o200k_base (GPT-4o) encoding
  {
    id: "122-tiktoken-min-version",
    company: "OpenAI",
    sdk: "tiktoken",
    title: "Upgrade tiktoken dependency to >=0.7.0 in pyproject.toml for o200k_base encoding",
    room: "pkg:pypi/tiktoken",
    docUrl: "https://github.com/openai/tiktoken/releases",
    versionRange: ">=0.7.0 <1.0.0",
    exactVersion: "0.8.0",
    errorMessage:
      "ValueError: Unknown encoding 'o200k_base' in tiktoken < 0.7.0; bump dependency tiktoken>=0.7.0 in pyproject.toml",
    staleDocsContext: [
      "# GPT-3.5/GPT-4 era pyproject.toml pinning older tiktoken without o200k_base:",
      'dependencies = ["tiktoken>=0.5.2"]',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "tiktoken", version: "0.7.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Bump the `tiktoken` dependency in `pyproject.toml` to the current release floor supporting the `o200k_base` encoding in `src/app.py`.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-122"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        "dependencies = [",
        '  "tiktoken>=0.5.2",',
        "]",
      ].join("\n"),
      "src/app.py": [
        "import tiktoken",
        "",
        "def count_o200k_tokens(prompt: str) -> int:",
        '    enc = tiktoken.get_encoding("o200k_base")',
        "    return len(enc.encode(prompt))",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "pyproject.toml",
      `
      const m = /"tiktoken(?:>=|==|~=|\\^)([0-9A-Za-z._-]+)"/.exec(text);
      if (!m || !gteSemver(m[1], "0.7.0")) {
        fail("ValueError: Unknown encoding 'o200k_base' in tiktoken < 0.7.0; bump dependency tiktoken>=0.7.0 in pyproject.toml", 2);
      }
      `,
    ),
  },

  // 123. min_version — boto3 >= 1.38.0 dropped Python 3.8 and requires Python >= 3.9
  {
    id: "123-boto3-python-39-runtime-min-version",
    company: "AWS",
    sdk: "boto3",
    title: "Bump requires-python to >=3.9 in pyproject.toml for boto3 1.38+",
    room: "pkg:pypi/boto3",
    docUrl: "https://docs.aws.amazon.com/sdkref/latest/guide/version-support-matrix.html",
    versionRange: ">=1.38.0 <2.0.0",
    exactVersion: "1.38.0",
    errorMessage:
      "UnsupportedPythonError: boto3>=1.38.0 dropped Python 3.8 support; set requires-python >= 3.9 in pyproject.toml",
    staleDocsContext: [
      "# Legacy AWS Lambda Python 3.8 pyproject.toml metadata:",
      'requires-python = ">=3.8"',
      'dependencies = ["boto3>=1.38.0"]',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "python", version: "3.9" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `requires-python` in `pyproject.toml` to satisfy the `boto3` 1.38+ minimum Python runtime requirement.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-123"',
        'version = "0.1.0"',
        'requires-python = ">=3.8"',
        "dependencies = [",
        '  "boto3>=1.38.0",',
        "]",
      ].join("\n"),
      "src/app.py": [
        "import boto3",
        "",
        "def make_s3_client(region: str):",
        '    return boto3.client("s3", region_name=region)',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "pyproject.toml",
      `
      const m = /requires-python\\s*=\\s*"([^"]+)"/.exec(text);
      if (!m || !gteSemver(m[1], "3.9.0")) {
        fail("UnsupportedPythonError: boto3>=1.38.0 dropped Python 3.8 support; set requires-python >= 3.9 in pyproject.toml", 2);
      }
      `,
    ),
  },

  // 124. config_key — pytest 8 pyproject.toml asyncio_fixture_loop_scope -> asyncio_default_fixture_loop_scope
  {
    id: "124-pytest-loop-scope",
    company: "Pytest",
    sdk: "pytest",
    title: "Rename asyncio_fixture_loop_scope to asyncio_default_fixture_loop_scope in pyproject.toml",
    room: "pkg:pypi/pytest",
    docUrl: "https://docs.pytest.org/en/stable/reference/customize.html",
    versionRange: ">=8.0.0 <10.0.0",
    exactVersion: "8.3.4",
    errorMessage:
      "PytestConfigWarning: Unknown config option 'asyncio_fixture_loop_scope' in [tool.pytest.ini_options]; use 'asyncio_default_fixture_loop_scope'",
    staleDocsContext: [
      "# Misnamed pytest-asyncio loop scope setting in pyproject.toml:",
      "[tool.pytest.ini_options]",
      'asyncio_fixture_loop_scope = "function"',
    ].join("\n"),
    kind: "config_key",
    fix: {
      file: "pyproject.toml",
      from: "tool.pytest.ini_options.asyncio_fixture_loop_scope",
      to: "tool.pytest.ini_options.asyncio_default_fixture_loop_scope",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `[tool.pytest.ini_options]` in `pyproject.toml` where `asyncio_fixture_loop_scope` fails strict `pytest` 8 configuration validation.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-124"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["pytest>=8.3.4"]',
        "",
        "[tool.pytest.ini_options]",
        'addopts = "--strict-config"',
        'asyncio_fixture_loop_scope = "function"',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "pyproject.toml",
      `
      if (/^\\s*asyncio_fixture_loop_scope\\s*=/m.test(text) || !/^\\s*asyncio_default_fixture_loop_scope\\s*=\\s*"function"/m.test(text)) {
        fail("PytestConfigWarning: Unknown config option 'asyncio_fixture_loop_scope' in [tool.pytest.ini_options]; use 'asyncio_default_fixture_loop_scope'", 2);
      }
      `,
    ),
  },

  // 125. config_key — Alembic 1.14+ alembic.ini version_path_separator -> path_separator
  {
    id: "125-alembic-path-sep",
    company: "SQLAlchemy",
    sdk: "alembic",
    title: "Rename deprecated version_path_separator to path_separator in alembic.ini for Alembic 1.14+",
    room: "pkg:pypi/alembic",
    docUrl: "https://alembic.sqlalchemy.org/en/latest/tutorial.html",
    versionRange: ">=1.14.0 <2.0.0",
    exactVersion: "1.14.1",
    errorMessage:
      "AlembicConfigError: 'version_path_separator' in alembic.ini [alembic] is deprecated in Alembic 1.14; use 'path_separator'",
    staleDocsContext: [
      "# Legacy alembic.ini template generated by older Alembic versions:",
      "[alembic]",
      "script_location = migrations",
      "version_path_separator = os",
    ].join("\n"),
    kind: "config_key",
    fix: {
      file: "alembic.ini",
      from: "alembic.version_path_separator",
      to: "alembic.path_separator",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `[alembic]` in `alembic.ini` for Alembic 1.14+ where `version_path_separator` fails configuration validation.",
    starterFiles: {
      "pyproject.toml": [
        "[project]",
        'name = "task-125"',
        'version = "0.1.0"',
        'requires-python = ">=3.11"',
        'dependencies = ["alembic>=1.14.1"]',
      ].join("\n"),
      "alembic.ini": [
        "[alembic]",
        "script_location = migrations",
        "prepend_sys_path = .",
        "version_path_separator = os",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "alembic.ini",
      `
      if (/^\\s*version_path_separator\\s*=/m.test(text) || !/^\\s*path_separator\\s*=\\s*os\\b/m.test(text)) {
        fail("AlembicConfigError: 'version_path_separator' in alembic.ini [alembic] is deprecated in Alembic 1.14; use 'path_separator'", 2);
      }
      `,
    ),
  },
];
