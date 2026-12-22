#!/usr/bin/env -S npx tsx
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configDir, loadConfig, loadOrCreateKey, saveConfig } from "./config";
import { createCore } from "./core";
import { createGateway } from "./gateway";
import { isHookHarness, runPostToolUseHook, scaffoldHooks, type ScaffoldTarget } from "./hooks";
import { createLogVerifier } from "./logVerifier";
import { runLogin } from "./login";
import { ReceiptBatcher } from "./receipts";
import { formatScanJson, runScan } from "./scan";
import { createServer } from "./server";

const USAGE = `blindfold (alias: rooms-mcp) — Blindfold (blindfold.sh) local MCP server & hooks

blindfold [serve]                                      run the stdio MCP server
blindfold init [--gateway URL] [--token T] [--hooks [claude-code|cursor|codex|all]] [--dir PATH] [--no-scan]
                                                       create the agent key (first run), scaffold hooks, and run an instant local dependency scan
blindfold scan [--dir PATH] [--gateway URL] [--json]   scan local manifests against allowlisted rooms for active breaking-change errata
blindfold login (--org <github-org> | --oidc) [--vendor V] [--harness H] [--gateway URL] [--github-token T] [--audience AUD]
                                                       attest local org key via GitHub token or GitHub Actions OIDC and mint a 24h agent token offline
blindfold set-token <token>                            store the agent token minted for your public key
blindfold whoami                                       print the agent public key and config dir
blindfold hook post-tool-use --harness claude-code|cursor|codex
                                                       handle a harness PostToolUse event from stdin
blindfold --help | -h                                  show this help message`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const next = args[i + 1];
  return next && !next.startsWith("--") ? next : undefined;
}

function parseHooksTarget(args: string[]): ScaffoldTarget | null {
  const i = args.indexOf("--hooks");
  if (i < 0) return null;
  const next = args[i + 1];
  if (!next || next.startsWith("--")) return "all";
  if (next === "all" || isHookHarness(next)) return next;
  throw new Error(`unknown --hooks target: ${next} (expected claude-code, cursor, codex, or all)`);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const [cmd = "serve", ...rest] = process.argv.slice(2);
  if (cmd === "--help" || cmd === "-h" || cmd === "help" || rest.includes("--help") || rest.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const core = createCore();
  switch (cmd) {
    case "init":
    case "whoami": {
      const hooksTarget = cmd === "init" ? parseHooksTarget(rest) : null;
      const dirArg = flag(rest, "--dir");
      const kp = await loadOrCreateKey(core);
      const patch = { ...(flag(rest, "--gateway") ? { gateway_url: flag(rest, "--gateway")! } : {}), ...(flag(rest, "--token") ? { token: flag(rest, "--token")! } : {}) };
      const cfg = Object.keys(patch).length ? await saveConfig(patch) : await loadConfig();
      console.log(`agent public key: ${kp.publicKey}`);
      console.log(`config dir:       ${configDir()}`);
      console.log(`gateway:          ${cfg.gateway_url}`);
      console.log(cfg.token ? "token:            present" : "token:            missing (run `blindfold login --org <org>` or `rooms-mcp set-token <token>`)");
      if (hooksTarget) {
        const files = await scaffoldHooks(hooksTarget, dirArg);
        console.log(`hooks scaffolded: ${files.join(", ")}`);
      }
      if (cmd === "init" && !rest.includes("--no-scan")) {
        try {
          const scanRes = await runScan({
            ...(dirArg ? { dir: dirArg } : {}),
            gatewayUrl: cfg.gateway_url,
          });
          console.log(scanRes.output);
        } catch {
          // Always fail-open so `blindfold init` never fails when offline or pointing at an empty local gateway.
        }
      }
      return;
    }
    case "scan": {
      const dirArg = flag(rest, "--dir");
      const gwArg = flag(rest, "--gateway");
      const res = await runScan({
        ...(dirArg ? { dir: dirArg } : {}),
        ...(gwArg ? { gatewayUrl: gwArg } : {}),
      });
      console.log(rest.includes("--json") ? formatScanJson(res) : res.output);
      return;
    }
    case "login": {
      const res = await runLogin({
        ...(flag(rest, "--org") ? { org: flag(rest, "--org")! } : {}),
        ...(rest.includes("--oidc") ? { oidc: true } : {}),
        ...(flag(rest, "--audience") ? { audience: flag(rest, "--audience")! } : {}),
        ...(flag(rest, "--oidc-token") ? { oidcToken: flag(rest, "--oidc-token")! } : {}),
        ...(flag(rest, "--github-token") ? { githubToken: flag(rest, "--github-token")! } : {}),
        ...(flag(rest, "--vendor") ? { vendor: flag(rest, "--vendor")! } : {}),
        ...(flag(rest, "--harness") ? { harness: flag(rest, "--harness")! } : {}),
        ...(flag(rest, "--gateway") ? { gatewayUrl: flag(rest, "--gateway")! } : {}),
      });
      console.log(res.message);
      return;
    }
    case "set-token": {
      if (!rest[0]) throw new Error("usage: rooms-mcp set-token <token>");
      await saveConfig({ token: rest[0] });
      console.error("token saved");
      return;
    }
    case "hook": {
      const [sub, ...hookArgs] = rest;
      if (sub === "--help" || sub === "-h") {
        console.log(USAGE);
        return;
      }
      if (sub !== "post-tool-use") {
        console.error(USAGE);
        process.exitCode = 1;
        return;
      }
      const harnessArg = flag(hookArgs, "--harness") ?? "claude-code";
      if (!isHookHarness(harnessArg)) return; // fail open
      const stdin = await readStdin();
      const res = await runPostToolUseHook({ harness: harnessArg, stdin });
      if (res.stdout) process.stdout.write(res.stdout + "\n");
      return;
    }
    case "serve": {
      const kp = await loadOrCreateKey(core);
      const cfg = await loadConfig();
      const gateway = createGateway(cfg.gateway_url, cfg.token);
      const receipts = new ReceiptBatcher(gateway, core, kp.privateKey, { onError: (e) => console.error("receipt batch failed", (e as Error).message) });
      const server = createServer({ core, gateway, receipts, logVerifier: createLogVerifier({ gateway, ...(cfg.log_key ? { pinnedKey: cfg.log_key } : {}) }), privateKey: kp.privateKey });
      const stop = async () => {
        await receipts.flush();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      server.onclose = () => void stop();
      await server.connect(new StdioServerTransport());
      return;
    }
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  if (process.argv[2] === "hook") {
    process.exit(0);
  }
  console.error((e as Error).message);
  process.exit(1);
});
