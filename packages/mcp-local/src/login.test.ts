import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { generateKeyPair, TOKEN_TTL_MS, verifyAgentToken } from "@cm/shared";
import { loadConfig } from "./config";
import { resolveGithubToken, runLogin } from "./login";
import { loadOrgKey, orgKeyPath } from "./org";

const execFileAsync = promisify(execFile);
const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(SRC_DIR, "..");

describe("blindfold login — GitHub Token flow (--org)", () => {
  it("resolves token priority: --github-token > GH_TOKEN > GITHUB_TOKEN > gh auth token fallback", () => {
    const ghSpy = vi.fn(() => "gho_from_cli\n");
    expect(
      resolveGithubToken({
        githubToken: "ghp_flag",
        env: { GH_TOKEN: "ghp_env1", GITHUB_TOKEN: "ghp_env2" },
        execGhToken: ghSpy,
      }),
    ).toBe("ghp_flag");
    expect(ghSpy).not.toHaveBeenCalled();

    expect(
      resolveGithubToken({
        env: { GH_TOKEN: "ghp_env1", GITHUB_TOKEN: "ghp_env2" },
        execGhToken: ghSpy,
      }),
    ).toBe("ghp_env1");

    expect(
      resolveGithubToken({
        env: { GITHUB_TOKEN: "ghp_env2" },
        execGhToken: ghSpy,
      }),
    ).toBe("ghp_env2");

    expect(
      resolveGithubToken({
        env: {},
        execGhToken: ghSpy,
      }),
    ).toBe("gho_from_cli");
    expect(ghSpy).toHaveBeenCalledTimes(1);

    expect(() =>
      resolveGithubToken({
        env: {},
        execGhToken: () => {
          throw new Error("not logged in");
        },
      }),
    ).toThrow(/no GitHub token found/);
  });

  it("attests org public key, NEVER sends any privateKey over the wire, mints a valid 24h AgentToken offline, and writes 0600 files", async () => {
    const dir = join(await mkdtemp(join(tmpdir(), "cm-login-gh-")), "rooms");
    const nowMs = 1_800_000_000_000;
    const wireCalls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];

    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const bodyStr = String(init?.body ?? "");
      wireCalls.push({ url, method: init?.method ?? "GET", headers, body: bodyStr });
      const parsed = JSON.parse(bodyStr) as { org: string; pubkey: string };
      return Response.json({
        verified: true,
        org: `gh:${parsed.org}`,
        pubkey: parsed.pubkey,
        method: "github_token",
      });
    });

    const res = await runLogin({
      org: "Acme-Labs",
      vendor: "anthropic",
      harness: "claude-code",
      gatewayUrl: "https://gw.blindfold.test/",
      configDir: dir,
      env: {},
      execGhToken: () => "gho_cli_token_abc123",
      fetchFn,
      now: () => nowMs,
    });

    expect(res.mode).toBe("github_token");
    expect(res.org).toBe("gh:acme-labs");
    expect(res.message).toBe("logged in as gh:acme-labs (24h agent token saved)");

    // Check key files & config permissions (0700 dir, 0600 files)
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(orgKeyPath(dir))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "agent.key.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "config.json"))).mode & 0o777).toBe(0o600);

    const orgKey = await loadOrgKey(orgKeyPath(dir));
    const agentKey = JSON.parse(await readFile(join(dir, "agent.key.json"), "utf8")) as {
      publicKey: string;
      privateKey: string;
    };
    expect(orgKey.org).toBe("gh:acme-labs");

    // Verify private keys NEVER left the device
    expect(wireCalls).toHaveLength(1);
    expect(wireCalls[0]!.url).toBe("https://gw.blindfold.test/v1/principals/verify/github-token");
    expect(wireCalls[0]!.method).toBe("POST");
    expect(wireCalls[0]!.headers.authorization).toBe("Bearer gho_cli_token_abc123");
    expect(JSON.parse(wireCalls[0]!.body)).toEqual({
      org: "acme-labs",
      pubkey: orgKey.publicKey,
    });
    const fullWire = JSON.stringify(wireCalls);
    expect(fullWire).not.toContain(orgKey.privateKey);
    expect(fullWire).not.toContain(agentKey.privateKey);

    // Verify saved 24h AgentToken cryptographically against orgKey.publicKey
    const savedCfg = await loadConfig(dir, {});
    expect(savedCfg.gateway_url).toBe("https://gw.blindfold.test");
    expect(savedCfg.token).toBe(res.token);
    const verifiedPayload = await verifyAgentToken(savedCfg.token!, orgKey.publicKey, nowMs + 5_000);
    expect(verifiedPayload).toEqual({
      v: 1,
      org: "gh:acme-labs",
      agent_key: agentKey.publicKey,
      harness: "claude-code",
      vendor: "anthropic",
      iat: nowMs,
      exp: nowMs + TOKEN_TTL_MS,
    });
  });

  it("refuses to save a token if a rogue gateway returns a swapped public key", async () => {
    const dir = join(await mkdtemp(join(tmpdir(), "cm-login-rogue-")), "rooms");
    const attackerKey = await generateKeyPair();
    const fetchFn = vi.fn(async () =>
      Response.json({
        verified: true,
        org: "gh:acme",
        pubkey: attackerKey.publicKey,
        method: "github_token",
      }),
    );

    await expect(
      runLogin({
        org: "acme",
        githubToken: "ghp_valid",
        gatewayUrl: "https://gw.blindfold.test",
        configDir: dir,
        env: {},
        fetchFn,
      }),
    ).rejects.toThrow(/different public key/);
  });
});

describe("blindfold login — GitHub Actions OIDC flow (--oidc)", () => {
  it("fetches OIDC JWT from ACTIONS_ID_TOKEN_REQUEST_URL, verifies pubkey via /v1/principals/verify/oidc, NEVER leaks private keys, and mints 24h token", async () => {
    const dir = join(await mkdtemp(join(tmpdir(), "cm-login-oidc-")), "rooms");
    const nowMs = 1_800_500_000_000;
    const wireCalls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];

    const fakeOidcJwt = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJodHRwczovL3Rva2VuLmFjdGlvbnMuZ2l0aHVidXNlcmNvbnRlbnQuY29tIn0.sig";

    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      wireCalls.push({
        url,
        method: init?.method ?? "GET",
        headers,
        ...(init?.body !== undefined ? { body: String(init.body) } : {}),
      });

      if (url.startsWith("https://vstoken.actions.githubusercontent.com/")) {
        expect(url).toBe("https://vstoken.actions.githubusercontent.com/_apis/idtoken?api-version=2.0&audience=blindfold");
        expect(headers.authorization).toBe("bearer actions_req_tok_xyz");
        return Response.json({ count: 1, value: fakeOidcJwt });
      }

      if (url === "https://gw.blindfold.test/v1/principals/verify/oidc") {
        expect(headers.authorization).toBe(`Bearer ${fakeOidcJwt}`);
        const parsed = JSON.parse(String(init?.body)) as { pubkey: string };
        return Response.json({
          verified: true,
          org: "gh:octo-ci",
          pubkey: parsed.pubkey,
          method: "github_oidc",
        });
      }

      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const res = await runLogin({
      oidc: true,
      vendor: "openai",
      harness: "codex",
      gatewayUrl: "https://gw.blindfold.test",
      configDir: dir,
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://vstoken.actions.githubusercontent.com/_apis/idtoken?api-version=2.0",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions_req_tok_xyz",
      },
      fetchFn,
      now: () => nowMs,
    });

    expect(res.mode).toBe("github_oidc");
    expect(res.org).toBe("gh:octo-ci");
    expect(res.message).toBe("logged in via GitHub OIDC as gh:octo-ci");

    expect((await stat(orgKeyPath(dir))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "agent.key.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "config.json"))).mode & 0o777).toBe(0o600);

    const orgKey = await loadOrgKey(orgKeyPath(dir));
    const agentKey = JSON.parse(await readFile(join(dir, "agent.key.json"), "utf8")) as {
      publicKey: string;
      privateKey: string;
    };

    // Private keys NEVER sent over the wire
    const fullWire = JSON.stringify(wireCalls);
    expect(fullWire).not.toContain(orgKey.privateKey);
    expect(fullWire).not.toContain(agentKey.privateKey);
    expect(JSON.parse(wireCalls[1]!.body!)).toEqual({ pubkey: orgKey.publicKey });

    // Token saved to config.json is valid for 24h under orgKey.publicKey
    const savedCfg = await loadConfig(dir, {});
    const verifiedPayload = await verifyAgentToken(savedCfg.token!, orgKey.publicKey, nowMs + 1_000);
    expect(verifiedPayload).toEqual({
      v: 1,
      org: "gh:octo-ci",
      agent_key: agentKey.publicKey,
      harness: "codex",
      vendor: "openai",
      iat: nowMs,
      exp: nowMs + TOKEN_TTL_MS,
    });
  });
});

describe("CLI entrypoints (--help and fail-open init scan)", () => {
  it("org-cli --help / -h prints usage to stdout and exits 0, and cli init auto-scans fail-open offline", async () => {
    const tsxBin = join(PKG_ROOT, "node_modules", ".bin", "tsx");
    const orgCli = join(SRC_DIR, "org-cli.ts");
    const mainCli = join(SRC_DIR, "cli.ts");

    const orgHelp = await execFileAsync(tsxBin, [orgCli, "--help"]);
    expect(orgHelp.stdout).toContain("cm-org keygen");
    expect(orgHelp.stderr).toBe("");

    const mainHelp = await execFileAsync(tsxBin, [mainCli, "--help"]);
    expect(mainHelp.stdout).toContain("blindfold scan");
    expect(mainHelp.stdout).toContain("blindfold login");

    // `blindfold init` against an unreachable gateway port still exits 0 and runs local dependency scan!
    const projDir = await mkdtemp(join(tmpdir(), "cm-cli-init-proj-"));
    const cfgDir = await mkdtemp(join(tmpdir(), "cm-cli-init-cfg-"));
    await writeFile(
      join(projDir, "package.json"),
      JSON.stringify({ dependencies: { next: "15.1.0", "@internal/private-pkg": "1.0.0" } }),
    );

    const initRun = await execFileAsync(
      tsxBin,
      [mainCli, "init", "--gateway", "http://127.0.0.1:1", "--dir", projDir],
      { env: { ...process.env, ROOMS_CONFIG_DIR: cfgDir } },
    );
    expect(initRun.stdout).toContain("agent public key:");
    expect(initRun.stdout).toContain("scanned 2 local dependencies (1 allowlisted rooms) -> 0 active breaking-change errata matched");
  });
});
