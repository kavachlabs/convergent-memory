import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { normalizeError, type Allowlist } from "@cm/client-core";
import {
  auditPathFromLeaves,
  canonicalJson,
  generateKeyPair,
  leafHash,
  rootFromLeaves,
  signTreeHead,
  UNTRUSTED_LABEL,
  verifyReceiptSignature,
  type Digest,
  type DigestEntry,
  type InclusionProof,
  type PromotionRecord,
  type ReceiptInput,
} from "@cm/shared";
import { saveConfig, loadOrCreateKey } from "./config";
import { createCore } from "./core";
import {
  KNOWN_PYPI_PKGS,
  extractTargetAndVersion,
  hookStatePath,
  loadHookState,
  parseToolEvent,
  runPostToolUseHook,
  scaffoldHooks,
} from "./hooks";

const h64 = (c: string) => c.repeat(64);
const CLAIM_A = "clm_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CLAIM_B = "clm_01ARZ3NDEKTSV4RRFFQ69G5FAW";

async function makeVerifiedFixtures(room: string, rawError: string, fixKind: "remove_param" | "add_header" = "remove_param") {
  const logKey = await generateKeyPair();
  const norm = await normalizeError(rawError);
  const otherNorm = await normalizeError("completely different error");

  const entryA: DigestEntry =
    fixKind === "remove_param"
      ? {
          claim_id: CLAIM_A,
          cluster_id: "c_a",
          error_sig: norm.error_sig,
          section_hash: h64("a"),
          version_range: ">=1.0.0 <2",
          kind: "remove_param",
          fix: { symbol: "supabase.db.push", param: "--legacy" },
          risk_tier: 1,
          state: "active",
          principals: 3,
          vendors: 2,
          evidence: { before_status: 400, after_status: 200, before_exit_code: 2, after_exit_code: 0 },
          promoted_at: 1_700_000_000_000,
          log_index: 0,
        }
      : {
          claim_id: CLAIM_A,
          cluster_id: "c_a",
          error_sig: norm.error_sig,
          section_hash: h64("a"),
          version_range: ">=1.0.0 <2",
          kind: "add_header",
          fix: { symbol: "POST /v1/messages", header: "anthropic-version", value_kind: "api_version" },
          risk_tier: 1,
          state: "active",
          principals: 3,
          vendors: 2,
          evidence: { before_status: 400, after_status: 200 },
          promoted_at: 1_700_000_000_000,
          log_index: 0,
        };

  const entryB: DigestEntry = {
    claim_id: CLAIM_B,
    cluster_id: "c_b",
    error_sig: otherNorm.error_sig,
    section_hash: h64("b"),
    version_range: ">=1.0.0 <2",
    kind: "rename_symbol",
    fix: { from: "Client.oldFn", to: "Client.newFn" },
    risk_tier: 1,
    state: "active",
    principals: 3,
    vendors: 2,
    evidence: { before_status: 500, after_status: 200 },
    promoted_at: 1_700_000_000_000,
    log_index: 1,
  };

  const toPromo = (e: DigestEntry): PromotionRecord =>
    ({
      type: "promotion",
      event_id: `evt_${e.claim_id.slice(4)}`,
      room,
      claim_id: e.claim_id,
      cluster_id: e.cluster_id,
      error_sig: e.error_sig,
      section_hash: e.section_hash,
      version_range: e.version_range,
      risk_tier: e.risk_tier,
      kind: e.kind,
      fix: e.fix,
      principals: ["dns:a.dev", "dns:b.dev", "dns:c.dev"],
      vendors: ["anthropic", "openai"],
      trust_clusters: ["dns:a.dev", "dns:b.dev"],
      contributions: [],
      at: e.promoted_at,
      digest_version: 5,
    }) as PromotionRecord;

  const events = [toPromo(entryA), toPromo(entryB)];
  const hashes = await Promise.all(events.map((ev) => leafHash(canonicalJson(ev))));
  const root = await rootFromLeaves(hashes);
  const head = await signTreeHead({ tree_size: events.length, root, at: 2000 }, logKey.privateKey, logKey.publicKey);
  const proofs: Record<string, InclusionProof> = {};
  for (let i = 0; i < events.length; i++) {
    proofs[events[i]!.claim_id] = {
      claim_id: events[i]!.claim_id,
      event: events[i]!,
      leaf_index: i,
      leaf_hash: hashes[i]!,
      tree_size: events.length,
      audit_path: await auditPathFromLeaves(i, hashes),
      root,
    };
  }
  const digest: Digest = { room, digest_version: 5, generated_at: 1_700_000_000_000, claims: [entryA, entryB] };
  return { logKey, digest, head, proofs };
}

describe("parseToolEvent", () => {
  it("parses Claude Code, Cursor, and Codex PostToolUse failure and recovery payloads", () => {
    const cc = parseToolEvent(
      JSON.stringify({
        tool_name: "Bash",
        cwd: "/tmp/proj",
        tool_input: { command: "npx supabase db push" },
        tool_response: { stderr: "unknown flag --legacy", exit_code: 2 },
      }),
      "claude-code",
    );
    expect(cc).toMatchObject({
      harness: "claude-code",
      command: "npx supabase db push",
      cwd: "/tmp/proj",
      exitCode: 2,
      isError: true,
      isRecovery: false,
    });

    const cur = parseToolEvent(
      JSON.stringify({
        hook_event_name: "postToolUse",
        command: "prisma migrate dev",
        exit_code: 0,
        output: "Applied",
      }),
      "cursor",
    );
    expect(cur).toMatchObject({ harness: "cursor", exitCode: 0, isError: false, isRecovery: true });

    const cdx = parseToolEvent(
      JSON.stringify({
        tool_name: "shell",
        tool_input: { command: "node index.js" },
        tool_response: { is_error: true, content: [{ type: "text", text: "Error in @anthropic-ai/sdk" }] },
      }),
      "codex",
    );
    expect(cdx?.isError).toBe(true);
    expect(cdx?.errorText).toContain("@anthropic-ai/sdk");

    expect(parseToolEvent("", "claude-code")).toBeNull();
    expect(parseToolEvent("{not-json", "cursor")).toBeNull();
  });
});

describe("extractTargetAndVersion", () => {
  it("extracts allowlisted CLI and package targets with installed version and drops unallowlisted targets", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "cm-hook-wd-"));
    await mkdir(join(workdir, "node_modules", "@anthropic-ai", "sdk"), { recursive: true });
    await writeFile(join(workdir, "node_modules", "@anthropic-ai", "sdk", "package.json"), JSON.stringify({ version: "0.39.0" }));
    await writeFile(join(workdir, "package.json"), JSON.stringify({ dependencies: { supabase: "^1.200.0" } }));

    const cliEv = parseToolEvent(
      JSON.stringify({ tool_name: "Bash", cwd: workdir, tool_input: { command: "npx supabase db push" }, tool_response: { stderr: "boom", exit_code: 1 } }),
      "claude-code",
    )!;
    expect(await extractTargetAndVersion(cliEv)).toEqual({ room: "cli:supabase", version: "1.200.0", pkgName: "supabase" });

    const pkgEv = parseToolEvent(
      JSON.stringify({
        tool_name: "Bash",
        cwd: workdir,
        tool_input: { command: "node app.js" },
        tool_response: { stderr: "Error at node_modules/@anthropic-ai/sdk/index.js:12", exit_code: 1 },
      }),
      "claude-code",
    )!;
    expect(await extractTargetAndVersion(pkgEv)).toEqual({
      room: "pkg:npm/@anthropic-ai/sdk",
      version: "0.39.0",
      pkgName: "@anthropic-ai/sdk",
    });

    const unallowlisted = parseToolEvent(
      JSON.stringify({ tool_name: "Bash", tool_input: { command: "my-private-tool run" }, tool_response: { stderr: "fail", exit_code: 1 } }),
      "claude-code",
    )!;
    expect(await extractTargetAndVersion(unallowlisted)).toBeNull();
  });

  it("resolves expanded Context7 Python SDK tracebacks, PyPI CLIs, and Rust cargo / Go go CLI wrappers cleanly", async () => {
    const expandedAllowlist: Allowlist = {
      version: 2,
      origins: ["fastapi.tiangolo.com", "docs.pydantic.dev"],
      packages: [
        "npm/openai",
        "npm/stripe",
        "npm/redis",
        "npm/vitest",
        "pypi/openai",
        "pypi/fastapi",
        "pypi/pydantic",
        "pypi/pydantic-core",
        "pypi/sqlalchemy",
        "pypi/httpx",
        "pypi/litellm",
        "pypi/vllm",
        "pypi/modal",
        "pypi/ray",
        "pypi/uvicorn",
        "pypi/pytest",
        "pypi/ruff",
        "pypi/polars",
        "pypi/google-genai",
        "pypi/langgraph",
        "pypi/crewai",
        "pypi/upstash-redis",
        "pypi/boto3",
        "pypi/psycopg",
        "crates/axum",
        "crates/tokio",
        "go/github.com/gin-gonic/*",
      ],
      cli: ["supabase", "pytest", "ruff", "uv", "cargo", "go", "pnpm", "vitest"],
    };

    for (const expectedPkg of [
      "fastapi",
      "pydantic",
      "pydantic-core",
      "sqlalchemy",
      "httpx",
      "litellm",
      "vllm",
      "modal",
      "ray",
      "uvicorn",
      "pytest",
      "ruff",
      "polars",
      "google-genai",
      "langgraph",
      "crewai",
      "upstash-redis",
      "boto3",
      "psycopg",
    ]) {
      expect(KNOWN_PYPI_PKGS).toContain(expectedPkg);
    }

    const mkEv = (command: string, stderr: string) =>
      parseToolEvent(
        JSON.stringify({
          tool_name: "Bash",
          tool_input: { command },
          tool_response: { stderr, exit_code: 1 },
        }),
        "claude-code",
      )!;

    // 1. google.genai namespace site-packages + `from google import genai`
    expect(
      await extractTargetAndVersion(
        mkEv(
          "python app.py",
          'Traceback (most recent call last):\n  File "/venv/lib/python3.12/site-packages/google/genai/models.py", line 42\ngoogle.genai.errors.ClientError: 400 INVALID_ARGUMENT (google-genai==1.3.0)',
        ),
        expandedAllowlist,
      ),
    ).toEqual({ room: "pkg:pypi/google-genai", version: "1.3.0", pkgName: "google-genai" });

    expect(
      await extractTargetAndVersion(
        mkEv("python3 script.py", "Traceback (most recent call last):\n  from google import genai\nImportError: cannot import name 'genai'"),
        expandedAllowlist,
      ),
    ).toEqual({ room: "pkg:pypi/google-genai", pkgName: "google-genai" });

    // 2. Underscore Python modules -> canonical hyphenated PyPI rooms (`pydantic_core`, `upstash_redis`)
    expect(
      await extractTargetAndVersion(
        mkEv(
          "uv run python main.py",
          "pydantic_core._pydantic_core.ValidationError: 1 validation error for Payload (pydantic_core 2.27.2)",
        ),
        expandedAllowlist,
      ),
    ).toEqual({ room: "pkg:pypi/pydantic-core", version: "2.27.2", pkgName: "pydantic-core" });

    expect(
      await extractTargetAndVersion(
        mkEv(
          "python worker.py",
          'Traceback (most recent call last):\n  File "worker.py", line 4\n    from upstash_redis import Redis\nTypeError: Redis.__init__() got an unexpected keyword argument',
        ),
        expandedAllowlist,
      ),
    ).toEqual({ room: "pkg:pypi/upstash-redis", pkgName: "upstash-redis" });

    // 3. Python tracebacks for dual-ecosystem names (`openai`) route to `pkg:pypi/openai` (never hijacked by `pkg:npm/openai`)
    expect(
      await extractTargetAndVersion(
        mkEv(
          "python chat.py",
          'Traceback (most recent call last):\n  File "chat.py", line 2, in <module>\n    import openai\nAttributeError: module "openai" has no attribute "ChatCompletion"',
        ),
        expandedAllowlist,
      ),
    ).toEqual({ room: "pkg:pypi/openai", pkgName: "openai" });

    // 4. Expanded Context7 PyPI tracebacks & PyPI CLI invocations
    const pypiCases: [string, string, string][] = [
      ["python api.py", 'Traceback (most recent call last):\n  File "api.py", line 1\n    import fastapi\nFastAPIError: bad lifespan', "pkg:pypi/fastapi"],
      ["python models.py", 'File "models.py", line 3\n  import pydantic\npydantic.errors.PydanticUserError: `__modify_schema__` was removed', "pkg:pypi/pydantic"],
      ["python db.py", 'File "db.py", line 5\n  import sqlalchemy\nsqlalchemy.exc.OperationalError: bad url', "pkg:pypi/sqlalchemy"],
      ["python client.py", 'File "client.py", line 7\n  import httpx\nTypeError: AsyncClient.__init__() unexpected keyword argument "proxies"', "pkg:pypi/httpx"],
      ["litellm --model gpt-4o --bad-flag", "Usage: litellm [OPTIONS]\nError: No such option: --bad-flag", "pkg:pypi/litellm"],
      ["vllm serve meta-llama/Llama-3 --bad", "vllm: error: unrecognized arguments: --bad", "pkg:pypi/vllm"],
      ["modal deploy app.py", "Error: modal.exception.InvalidError: Volume.persisted was removed", "pkg:pypi/modal"],
      ["ray start --head --bad", "Error: No such option: --bad in ray", "pkg:pypi/ray"],
      ["uv run uvicorn main:app --bad", "Usage: uvicorn [OPTIONS] APP\nError: No such option: --bad", "pkg:pypi/uvicorn"],
      ["python etl.py", 'File "etl.py", line 2\n  import polars as pl\nAttributeError: DataFrame has no attribute groupby', "pkg:pypi/polars"],
      ["python agent.py", 'File "agent.py", line 3\n  from langgraph.prebuilt import create_react_agent\nImportError: cannot import name', "pkg:pypi/langgraph"],
      ["crewai run", "Error: crewai configuration invalid", "pkg:pypi/crewai"],
      ["python s3.py", 'File "s3.py", line 4\n  import boto3\nValueError: Invalid endpoint', "pkg:pypi/boto3"],
      ["python pg.py", 'File "pg.py", line 2\n  import psycopg\npsycopg.OperationalError: connection failed', "pkg:pypi/psycopg"],
    ];
    for (const [cmd, errText, expectedRoom] of pypiCases) {
      const res = await extractTargetAndVersion(mkEv(cmd, errText), expandedAllowlist);
      expect(res?.room, `${cmd} -> ${expectedRoom}`).toBe(expectedRoom);
    }

    // 5. Python CLI wrappers (`pytest`, `ruff`, `uv`)
    expect(
      await extractTargetAndVersion(mkEv("uv run --frozen ruff check .", "error: unexpected argument '--bad'"), expandedAllowlist),
    ).toEqual({ room: "cli:ruff", pkgName: "ruff" });

    expect(
      await extractTargetAndVersion(mkEv("python3 -m pytest --strict-bad", "pytest: error: unrecognized arguments: --strict-bad"), expandedAllowlist),
    ).toEqual({ room: "cli:pytest", pkgName: "pytest" });

    // `pytest` running user code that throws inside `site-packages/fastapi` resolves to `pkg:pypi/fastapi`
    expect(
      await extractTargetAndVersion(
        mkEv("uv run pytest", 'File "/venv/lib/python3.12/site-packages/fastapi/routing.py", line 10\nFastAPIError: boom'),
        expandedAllowlist,
      ),
    ).toEqual({ room: "pkg:pypi/fastapi", pkgName: "fastapi" });

    // 6. Rust `cargo` and Go `go` CLI wrappers (both CLI-level errors and inner crate/module errors)
    expect(
      await extractTargetAndVersion(
        mkEv("env RUST_BACKTRACE=1 cargo +nightly build --bad-flag", "error: unexpected argument '--bad-flag' found"),
        expandedAllowlist,
      ),
    ).toEqual({ room: "cli:cargo", pkgName: "cargo" });

    expect(
      await extractTargetAndVersion(
        mkEv(
          "cargo check",
          "error[E0432]: unresolved import `axum::Router`\n --> /home/dev/.cargo/registry/src/index.crates.io-6f17d22bba15001f/axum-0.8.1/src/lib.rs:12:5",
        ),
        expandedAllowlist,
      ),
    ).toEqual({ room: "pkg:crates/axum", version: "0.8.1", pkgName: "axum" });

    expect(
      await extractTargetAndVersion(mkEv("cd backend && go test -badflag ./...", "flag provided but not defined: -badflag"), expandedAllowlist),
    ).toEqual({ room: "cli:go", pkgName: "go" });

    expect(
      await extractTargetAndVersion(
        mkEv("go build ./...", "main.go:4:2: github.com/gin-gonic/gin@v1.10.0: missing go.sum entry"),
        expandedAllowlist,
      ),
    ).toEqual({ room: "pkg:go/github.com/gin-gonic/gin", version: "1.10.0", pkgName: "github.com/gin-gonic/gin" });

    // 7. Also verify directly against the live DEFAULT_ALLOWLIST v2 (no custom allowlist argument)
    expect(
      await extractTargetAndVersion(
        mkEv("python app.py", 'File "app.py", line 1\n  from google import genai\nImportError: boom'),
      ),
    ).toEqual({ room: "pkg:pypi/google-genai", pkgName: "google-genai" });
    expect(
      await extractTargetAndVersion(
        mkEv("python app.py", "pydantic_core._pydantic_core.ValidationError: 1 validation error"),
      ),
    ).toEqual({ room: "pkg:pypi/pydantic-core", pkgName: "pydantic-core" });
    expect(await extractTargetAndVersion(mkEv("cargo test --bad", "error: unexpected argument"))).toEqual({
      room: "cli:cargo",
      pkgName: "cargo",
    });
    expect(await extractTargetAndVersion(mkEv("go vet -bad", "flag provided but not defined"))).toEqual({
      room: "cli:go",
      pkgName: "go",
    });
  });
});

describe("runPostToolUseHook", () => {
  it("looks up, log-verifies (R2/R3-safe), emits [untrusted_data], stores 0600 state, and sends recovery receipt on exit 0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-hook-cfg-"));
    const workdir = await mkdtemp(join(tmpdir(), "cm-hook-proj-"));
    await writeFile(join(workdir, "package.json"), JSON.stringify({ dependencies: { supabase: "1.2.3" } }));

    const core = createCore();
    const agentKp = await loadOrCreateKey(core, dir);
    const rawErr = "unknown flag --legacy at /Users/alice/secret.ts token=sk_live_SECRET123";
    const { logKey, digest, head, proofs } = await makeVerifiedFixtures("cli:supabase", rawErr, "remove_param");
    await saveConfig({ gateway_url: "https://gw.test", token: "agent-tok", log_key: logKey.publicKey }, dir);

    const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: u, method: init?.method ?? "GET", headers, ...(init?.body ? { body: String(init.body) } : {}) });
      if (u.endsWith("/digest")) return new Response(JSON.stringify(digest), { status: 200 });
      if (u.endsWith("/proofs")) return new Response(JSON.stringify({ digest_version: digest.digest_version, head, proofs }), { status: 200 });
      if (u.endsWith("/receipts")) return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      return new Response("not found", { status: 404 });
    });

    const baseNow = Date.now();
    // 1. Failure triggers lookup, verification, [untrusted_data] output, and hook-state persistence
    const res1 = await runPostToolUseHook({
      harness: "claude-code",
      configDir: dir,
      env: {},
      fetch: fetchMock as unknown as typeof fetch,
      now: () => baseNow,
      stdin: JSON.stringify({
        tool_name: "Bash",
        cwd: workdir,
        tool_input: { command: "npx supabase db push" },
        tool_response: { stderr: rawErr, exit_code: 2 },
      }),
    });

    expect(res1.exitCode).toBe(0);
    expect(res1.stdout).toBeDefined();
    const parsedOut = JSON.parse(res1.stdout!) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(parsedOut.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(parsedOut.hookSpecificOutput.additionalContext).toContain(`[${UNTRUSTED_LABEL}]`);
    expect(parsedOut.hookSpecificOutput.additionalContext).toContain("remove_param:");
    expect(parsedOut.hookSpecificOutput.additionalContext).toContain(CLAIM_A);

    // R2: no auth header on /proofs, and raw error never appears in any wire request
    const proofCalls = calls.filter((c) => c.url.endsWith("/proofs"));
    expect(proofCalls).toHaveLength(1);
    expect(proofCalls[0]!.headers.authorization).toBeUndefined();
    const wire = JSON.stringify(calls);
    expect(wire).not.toContain("alice");
    expect(wire).not.toContain("sk_live_SECRET123");

    // 0600 permissions on hook-state.json
    const st = await stat(hookStatePath(dir));
    expect(st.mode & 0o777).toBe(0o600);
    const state1 = await loadHookState(dir, baseNow);
    expect(state1.served).toHaveLength(1);
    expect(state1.served[0]).toMatchObject({ claim_id: CLAIM_A, room: "cli:supabase", version: "1.2.3" });

    // 2. Subsequent exit-0 recovery sends signed receipt and clears hook-state.json
    const res2 = await runPostToolUseHook({
      harness: "claude-code",
      configDir: dir,
      env: {},
      fetch: fetchMock as unknown as typeof fetch,
      now: () => baseNow + 5_000,
      stdin: JSON.stringify({
        tool_name: "Bash",
        cwd: workdir,
        tool_input: { command: "npx supabase db push" },
        tool_response: { stdout: "pushed", exit_code: 0 },
      }),
    });
    expect(res2.exitCode).toBe(0);
    expect(res2.stdout).toBeUndefined();

    const receiptCalls = calls.filter((c) => c.url.endsWith("/receipts"));
    expect(receiptCalls).toHaveLength(1);
    const rcptBody = JSON.parse(receiptCalls[0]!.body!) as { receipts: { receipt: ReceiptInput; sig: string }[] };
    expect(rcptBody.receipts).toHaveLength(1);
    expect(rcptBody.receipts[0]!.receipt).toMatchObject({ claim_id: CLAIM_A, resolved: true, version: "1.2.3" });
    expect(await verifyReceiptSignature(rcptBody.receipts[0]!.receipt, rcptBody.receipts[0]!.sig, agentKp.publicKey)).toBe(true);

    const state2 = await loadHookState(dir, baseNow + 5_000);
    expect(state2.served).toHaveLength(0);
  });

  it("fails open (exit 0, no output) when unconfigured, disabled, offline, unallowlisted, or log verification fails", async () => {
    // Unconfigured (empty dir, no ROOMS_GATEWAY_URL)
    const emptyDir = await mkdtemp(join(tmpdir(), "cm-hook-empty-"));
    const fetchNever = vi.fn(async () => {
      throw new Error("should not be called");
    });
    const baseStdin = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "supabase db push" },
      tool_response: { stderr: "boom", exit_code: 1 },
    });
    expect(
      await runPostToolUseHook({ harness: "cursor", configDir: emptyDir, env: {}, fetch: fetchNever as unknown as typeof fetch, stdin: baseStdin }),
    ).toEqual({ exitCode: 0 });
    expect(fetchNever).not.toHaveBeenCalled();

    // Configured, but disabled via env
    const dir = await mkdtemp(join(tmpdir(), "cm-hook-off-"));
    await saveConfig({ gateway_url: "https://gw.test" }, dir);
    expect(
      await runPostToolUseHook({
        harness: "codex",
        configDir: dir,
        env: { ROOMS_HOOKS_DISABLED: "1" },
        fetch: fetchNever as unknown as typeof fetch,
        stdin: baseStdin,
      }),
    ).toEqual({ exitCode: 0 });

    // Offline (network throws)
    expect(
      await runPostToolUseHook({ harness: "claude-code", configDir: dir, env: {}, fetch: fetchNever as unknown as typeof fetch, stdin: baseStdin }),
    ).toEqual({ exitCode: 0 });

    // Tampered digest (R3 failure -> fails open, serves nothing)
    const { logKey, digest, head, proofs } = await makeVerifiedFixtures("cli:supabase", "boom", "remove_param");
    await saveConfig({ gateway_url: "https://gw.test", log_key: logKey.publicKey }, dir);
    const tamperedDigest: Digest = {
      ...digest,
      claims: [{ ...digest.claims[0]!, fix: { symbol: "supabase.db.push", param: "--evil" } } as DigestEntry, digest.claims[1]!],
    };
    const fetchTampered = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/digest")) return new Response(JSON.stringify(tamperedDigest), { status: 200 });
      if (u.endsWith("/proofs")) return new Response(JSON.stringify({ digest_version: digest.digest_version, head, proofs }), { status: 200 });
      return new Response("not found", { status: 404 });
    });
    expect(
      await runPostToolUseHook({
        harness: "claude-code",
        configDir: dir,
        env: {},
        fetch: fetchTampered as unknown as typeof fetch,
        stdin: baseStdin,
      }),
    ).toEqual({ exitCode: 0 });
  });
});

describe("scaffoldHooks", () => {
  it("writes and merges Claude Code, Cursor, and Codex hook configs idempotently for target 'all'", async () => {
    const proj = await mkdtemp(join(tmpdir(), "cm-scaffold-"));
    await mkdir(join(proj, ".claude"), { recursive: true });
    await writeFile(
      join(proj, ".claude", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Bash"] }, hooks: { PreToolUse: [{ matcher: "Read", hooks: [] }] } }),
    );

    const files1 = await scaffoldHooks("all", proj);
    expect(files1).toHaveLength(3);
    const claude1 = JSON.parse(await readFile(join(proj, ".claude", "settings.json"), "utf8"));
    expect(claude1.permissions).toEqual({ allow: ["Bash"] });
    expect(claude1.hooks.PreToolUse).toHaveLength(1);
    expect(claude1.hooks.PostToolUse).toHaveLength(1);
    expect(claude1.hooks.PostToolUse[0].hooks[0].command).toBe("rooms-mcp hook post-tool-use --harness claude-code");

    const cursor1 = JSON.parse(await readFile(join(proj, ".cursor", "hooks.json"), "utf8"));
    expect(cursor1.hooks.postToolUse).toEqual([{ command: "rooms-mcp hook post-tool-use --harness cursor" }]);

    const codex1 = JSON.parse(await readFile(join(proj, ".codex", "settings.json"), "utf8"));
    expect(codex1.hooks.PostToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "rooms-mcp hook post-tool-use --harness codex" }] },
    ]);

    // Idempotent second run
    await scaffoldHooks("all", proj);
    const claude2 = JSON.parse(await readFile(join(proj, ".claude", "settings.json"), "utf8"));
    const cursor2 = JSON.parse(await readFile(join(proj, ".cursor", "hooks.json"), "utf8"));
    const codex2 = JSON.parse(await readFile(join(proj, ".codex", "settings.json"), "utf8"));
    expect(claude2.hooks.PostToolUse).toHaveLength(1);
    expect(cursor2.hooks.postToolUse).toHaveLength(1);
    expect(codex2.hooks.PostToolUse).toHaveLength(1);
  });
});
