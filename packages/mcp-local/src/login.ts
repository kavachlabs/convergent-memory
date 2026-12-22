/**
 * `blindfold login` — Zero-DNS-TXT contributor onboarding (GitHub Token & GitHub Actions OIDC).
 *
 * Security invariants:
 *  - Both `org.key.json` and `agent.key.json` are generated locally (`0600` in `0700` dir); private keys NEVER leave the machine.
 *  - The gateway only ever receives `orgKey.publicKey` (`POST /v1/principals/verify/github-token` or `POST /v1/principals/verify/oidc`).
 *  - The 24h `AgentToken` is minted 100% offline on device with `signAgentToken` (`@cm/shared`) and stored (`0600`) in `config.json`.
 *  - Fallback `gh auth token` execution uses `execFileSync("gh", ["auth", "token"])` with zero shell invocation.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  type AgentTokenPayload,
  generateKeyPair,
  HARNESS_RE,
  ORG_ID_RE,
  signAgentToken,
  TOKEN_TTL_MS,
  VENDOR_RE,
} from "@cm/shared";
import { configDir, loadConfig, loadOrCreateKey, saveConfig } from "./config";
import { keygen, loadOrgKey, orgKeyPath, saveOrgKey, type FetchFn, type OrgKeyFile } from "./org";

export const VERIFY_GITHUB_TOKEN_PATH = "/v1/principals/verify/github-token";
export const VERIFY_OIDC_PATH = "/v1/principals/verify/oidc";
export const DEFAULT_OIDC_AUDIENCE = "blindfold";

export interface LoginOptions {
  /** GitHub org login (`acme` or `gh:acme`) for GitHub Token verification. Mutually exclusive with `oidc`. */
  org?: string;
  /** Enable GitHub Actions OIDC verification (`POST /v1/principals/verify/oidc`). Mutually exclusive with `org`. */
  oidc?: boolean;
  /** OIDC audience (default: `"blindfold"`). */
  audience?: string;
  /** Explicit OIDC JWT (for testing or pre-fetched OIDC tokens); otherwise fetched from `ACTIONS_ID_TOKEN_REQUEST_URL`. */
  oidcToken?: string;
  /** Explicit GitHub personal/CLI token; otherwise resolved from `GH_TOKEN` / `GITHUB_TOKEN` / `gh auth token`. */
  githubToken?: string;
  /** Model vendor recorded in the 24h AgentToken (`anthropic`, `openai`, `google`, ...). */
  vendor?: string;
  /** Harness recorded in the 24h AgentToken (`claude-code`, `cursor`, `codex`, ...). */
  harness?: string;
  /** Gateway base URL; defaults to configured `gateway_url`. */
  gatewayUrl?: string;
  /** Config directory override (`~/.config/rooms` by default). */
  configDir?: string;
  /** Process environment override for testing. */
  env?: NodeJS.ProcessEnv;
  /** Injectable HTTP fetch implementation. */
  fetchFn?: FetchFn;
  /** Injectable `gh auth token` reader for testing; defaults to safe `execFileSync("gh", ["auth", "token"])`. */
  execGhToken?: () => string;
  /** Clock override (ms since epoch) for deterministic token minting in tests. */
  now?: () => number;
}

export interface LoginResult {
  mode: "github_token" | "github_oidc";
  org: string;
  gatewayUrl: string;
  orgPublicKey: string;
  agentPublicKey: string;
  token: string;
  payload: AgentTokenPayload;
  message: string;
}

interface VerifyResponseBody {
  verified?: boolean;
  org?: string;
  pubkey?: string;
  method?: string;
  error?: string;
  path?: string;
}

function defaultHarness(env: NodeJS.ProcessEnv): string {
  if (env.CURSOR_TRACE_ID || env.CURSOR_SESSION_ID) return "cursor";
  if (env.CODEX_SANDBOX || env.CODEX_HOME) return "codex";
  return "claude-code";
}

function defaultVendor(harness: string, env: NodeJS.ProcessEnv): string {
  if (harness === "codex") return "openai";
  if (env.OPENAI_API_KEY && !env.ANTHROPIC_API_KEY) return "openai";
  if ((env.GEMINI_API_KEY || env.GOOGLE_API_KEY) && !env.ANTHROPIC_API_KEY) return "google";
  return "anthropic";
}

function defaultExecGhToken(): string {
  return execFileSync("gh", ["auth", "token"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  }).trim();
}

export function resolveGithubToken(opts: Pick<LoginOptions, "githubToken" | "env" | "execGhToken">): string {
  if (opts.githubToken && opts.githubToken.trim()) {
    return opts.githubToken.trim();
  }
  const env = opts.env ?? process.env;
  const fromEnv = (env.GH_TOKEN || env.GITHUB_TOKEN || "").trim();
  if (fromEnv) return fromEnv;

  const execFn = opts.execGhToken ?? defaultExecGhToken;
  try {
    const fromGh = execFn().trim();
    if (fromGh) return fromGh;
  } catch {
    // Fall through to uniform actionable error (never leak subprocess stderr).
  }
  throw new Error("no GitHub token found: pass --github-token, set GH_TOKEN / GITHUB_TOKEN, or run 'gh auth login'");
}

export async function fetchActionsOidcToken(
  fetchFn: FetchFn,
  audience: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const reqUrl = (env.ACTIONS_ID_TOKEN_REQUEST_URL || "").trim();
  const reqToken = (env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || "").trim();
  if (!reqUrl || !reqToken) {
    throw new Error(
      "missing ACTIONS_ID_TOKEN_REQUEST_URL or ACTIONS_ID_TOKEN_REQUEST_TOKEN (ensure GitHub Actions job has `permissions: { id-token: write }`, or pass --oidc-token)",
    );
  }
  const sep = reqUrl.includes("?") ? "&" : "?";
  const url = `${reqUrl}${sep}audience=${encodeURIComponent(audience)}`;
  const res = await fetchFn(url, {
    method: "GET",
    headers: {
      authorization: `bearer ${reqToken}`,
      accept: "application/json; api-version=2.0",
    },
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new Error(`OIDC token request failed (${res.status})`);
  }
  const obj = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  const jwt =
    typeof obj?.value === "string" && obj.value.trim()
      ? obj.value.trim()
      : typeof obj?.token === "string" && obj.token.trim()
        ? obj.token.trim()
        : "";
  if (!jwt) {
    throw new Error("OIDC token response did not include a JWT `value`");
  }
  return jwt;
}

async function loadOrCreateOrgKeyFile(dir: string): Promise<{ key: OrgKeyFile; path: string }> {
  const path = orgKeyPath(dir);
  if (existsSync(path)) {
    return { key: await loadOrgKey(path), path };
  }
  return { key: await keygen(path), path };
}

async function postBearerJson(
  fetchFn: FetchFn,
  gatewayUrl: string,
  path: string,
  bearer: string,
  body: Record<string, unknown>,
): Promise<VerifyResponseBody> {
  const res = await fetchFn(gatewayUrl.replace(/\/+$/, "") + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: VerifyResponseBody | null = null;
  try {
    parsed = JSON.parse(text) as VerifyResponseBody;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const code = typeof parsed?.error === "string" ? parsed.error : "error";
    const at = typeof parsed?.path === "string" ? parsed.path : undefined;
    throw new Error(`gateway ${res.status} ${code}${at ? ` at ${at}` : ""}`);
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("gateway returned invalid JSON verification response");
  }
  return parsed;
}

function normalizeCanonicalGhOrg(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^gh:/, "");
  const orgId = `gh:${cleaned}`;
  if (!cleaned || !ORG_ID_RE.test(orgId)) {
    throw new Error(`invalid GitHub org: ${raw}`);
  }
  return orgId;
}

/**
 * Execute `blindfold login` (either `--org <github-org>` or `--oidc`), verify `orgKey.publicKey` against the gateway,
 * mint a 24h `AgentToken` locally offline using `signAgentToken`, and persist (`0600`) to `config.json`.
 */
export async function runLogin(opts: LoginOptions): Promise<LoginResult> {
  const env = opts.env ?? process.env;
  const dir = opts.configDir ?? configDir(env);
  const fetchFn: FetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? Date.now;

  const hasOrg = Boolean(opts.org && opts.org.trim());
  const isOidc = Boolean(opts.oidc);
  if ((hasOrg ? 1 : 0) + (isOidc ? 1 : 0) !== 1) {
    throw new Error("usage: blindfold login (--org <github-org> | --oidc)");
  }

  const harness = (opts.harness?.trim().toLowerCase() || defaultHarness(env));
  if (!HARNESS_RE.test(harness)) {
    throw new Error(`bad --harness: ${harness}`);
  }
  const vendor = (opts.vendor?.trim().toLowerCase() || defaultVendor(harness, env));
  if (!VENDOR_RE.test(vendor)) {
    throw new Error(`bad --vendor: ${vendor}`);
  }

  const cfg = await loadConfig(dir, env);
  const gatewayUrl = (opts.gatewayUrl?.trim() || cfg.gateway_url).replace(/\/+$/, "");

  const { key: orgKey, path: orgFile } = await loadOrCreateOrgKeyFile(dir);
  const agentKey = await loadOrCreateKey({ generateKeyPair }, dir);

  let resolvedOrg: string;
  let mode: "github_token" | "github_oidc";

  if (isOidc) {
    mode = "github_oidc";
    const audience = opts.audience?.trim() || DEFAULT_OIDC_AUDIENCE;
    const jwt = opts.oidcToken?.trim() || (await fetchActionsOidcToken(fetchFn, audience, env));
    const verified = await postBearerJson(fetchFn, gatewayUrl, VERIFY_OIDC_PATH, jwt, {
      pubkey: orgKey.publicKey,
    });
    if (verified.verified === false) {
      throw new Error("gateway rejected GitHub OIDC verification");
    }
    if (verified.pubkey !== undefined && verified.pubkey !== orgKey.publicKey) {
      throw new Error("gateway bound a different public key than our local org key");
    }
    if (typeof verified.org !== "string" || !verified.org.trim()) {
      throw new Error("gateway OIDC verification response did not return an org id");
    }
    resolvedOrg = ORG_ID_RE.test(verified.org) ? verified.org : normalizeCanonicalGhOrg(verified.org);
  } else {
    mode = "github_token";
    const expectedOrg = normalizeCanonicalGhOrg(opts.org!);
    const ghLogin = expectedOrg.slice("gh:".length);
    const ghToken = resolveGithubToken(opts);
    const verified = await postBearerJson(fetchFn, gatewayUrl, VERIFY_GITHUB_TOKEN_PATH, ghToken, {
      org: ghLogin,
      pubkey: orgKey.publicKey,
    });
    if (verified.verified === false) {
      throw new Error("gateway rejected GitHub org membership verification");
    }
    if (verified.pubkey !== undefined && verified.pubkey !== orgKey.publicKey) {
      throw new Error("gateway bound a different public key than our local org key");
    }
    resolvedOrg =
      typeof verified.org === "string" && verified.org.trim() ? normalizeCanonicalGhOrg(verified.org) : expectedOrg;
    if (resolvedOrg !== expectedOrg) {
      throw new Error(`gateway returned mismatched org ${resolvedOrg} (expected ${expectedOrg})`);
    }
  }

  // Persist bound org id onto org.key.json (0600) so subsequent cm-org commands know the org automatically.
  await saveOrgKey(orgFile, {
    publicKey: orgKey.publicKey,
    privateKey: orgKey.privateKey,
    org: resolvedOrg,
  });

  // Mint 24h AgentToken 100% locally offline with @cm/shared signAgentToken (privateKey never left this device).
  const iat = now();
  const payload: AgentTokenPayload = {
    v: 1,
    org: resolvedOrg,
    agent_key: agentKey.publicKey,
    harness,
    vendor,
    iat,
    exp: iat + TOKEN_TTL_MS,
  };
  const token = await signAgentToken(payload, orgKey.privateKey);

  // Persist token + gateway_url to config.json (0600).
  await saveConfig({ gateway_url: gatewayUrl, token }, dir);

  const message =
    mode === "github_oidc"
      ? `logged in via GitHub OIDC as ${resolvedOrg}`
      : `logged in as ${resolvedOrg} (24h agent token saved)`;

  return {
    mode,
    org: resolvedOrg,
    gatewayUrl,
    orgPublicKey: orgKey.publicKey,
    agentPublicKey: agentKey.publicKey,
    token,
    payload,
    message,
  };
}
