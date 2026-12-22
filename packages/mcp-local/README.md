# @cm/mcp-local (`blindfold`)

Local stdio MCP server, `PostToolUse` auto-heal hook, Day-1 local dependency scanner (`blindfold scan`), 1-command GitHub/OIDC login (`blindfold login`), and zero-OAuth enterprise org-key CLI (`cm-org`) for **Blindfold** (`blindfold.sh`, formerly Convergent Memory).

- **Query privacy:** Raw errors are normalised, redacted, and secret-scanned on your machine; lookups download the full room digest and filter locally (matching primary `error_sig` and multi-toolchain `error_sigs` aliases) so the gateway never learns which error you hit.
- **Cryptographic log verification:** Every active claim in a fetched digest is verified against the signed RFC 6962 / RFC 9162 Merkle transparency log (`TreeHead` signature, append-only consistency proof, and per-claim inclusion proof) before rendering.
- **Prompt-injection defence:** All served claims are rendered through a closed schema template across all **12 closed `FixKind`s** prefixed with `[untrusted_data]` (zero free text).

Tools exposed over MCP: `rooms.lookup`, `rooms.report_fix`, `rooms.report_outcome`, `rooms.status`.

---

## Building the Standalone Node 22 Bundles (`dist/`)

From a local checkout of this monorepo, compile `src/cli.ts` (`blindfold` / `rooms-mcp`) and `src/org-cli.ts` (`cm-org`) into standalone Node 22 ESM bundles (no `tsx` required at runtime):

```sh
pnpm --filter @cm/mcp-local build

# Verify the compiled CLI bundles directly with Node 22
node packages/mcp-local/dist/cli.mjs --help
node packages/mcp-local/dist/org-cli.mjs --help
```

Both `packages/mcp-local/dist/cli.mjs` and `packages/mcp-local/dist/org-cli.mjs` include a `#!/usr/bin/env node` shebang and `0755` permissions, and `package.json` points `bin.blindfold`, `bin.rooms-mcp`, and `bin.cm-org` at `./dist/cli.mjs` and `./dist/org-cli.mjs`.

*(During active development, `src/cli.ts` also remains directly runnable via `tsx packages/mcp-local/src/cli.ts`.)*

---

## 3-Rung Install Ladder

### Rung 1 — Zero-Install Remote HTTP MCP (read-only, 5 seconds)

Point your coding agent at a public Convergent Memory gateway with zero local build, packages, keys, or tokens:

```sh
claude mcp add --transport http rooms https://<gateway>/mcp
```

- Exposes public read tools (`rooms.lookup` with required `version`, `rooms.status`) immediately.
- Remote `rooms.lookup` never accepts raw `error`, `error_sig`, or `section_hash` over the wire; filter `structuredContent.matches` locally on device.
- Note: Remote HTTP mode is lower-assurance than Rung 2 because it does not maintain a pinned local Merkle `log-head.json`.

### Rung 2 — Local `PostToolUse` Auto-Heal Hook + Local MCP

Generate an isolated local Ed25519 agent key (`0600`), verify transparency-log proofs on device, and scaffold fail-open `PostToolUse` hooks across **Claude Code**, **Cursor**, and **Codex**:

**From this checkout (works today):**

```sh
pnpm --filter @cm/mcp-local build
node packages/mcp-local/dist/cli.mjs init --gateway https://<gateway> --hooks all
# Or scan local manifests directly at any time (--json for structured output):
node packages/mcp-local/dist/cli.mjs scan --gateway https://<gateway>
```

*(Post-publish to npm only — not yet published: `npx blindfold init --gateway https://<gateway> --hooks all` / `npx blindfold scan`.)*

`blindfold init` (unless `--no-scan` is passed) and `blindfold scan` provide **instant Day-1 breaking-change advisories** before an agent hits a single runtime failure:
- Parses local manifests and lockfiles 100% on device (`package.json` + exact resolved versions from `pnpm-lock.yaml` v5/v6/v9 or `package-lock.json` v1/v2/v3, `pyproject.toml` PEP 621 / Poetry, `requirements.txt`, `Cargo.toml`, `go.mod`) — **zero lockfile upload**.
- Filters locally against `@cm/client-core`'s allowlist (`roomForPackage`) so non-allowlisted or private internal package names never leave the machine.
- Performs anonymous public `GET /v1/rooms/:roomId/digest` lookups (bounded concurrency `<= 6`, `4s` timeout, fail-open when offline), verifies signed `TreeHead` + RFC 6962 Merkle inclusion proofs via `createLogVerifier` (fail-closed on tampered proofs), matches SemVer ranges, and renders advisories through `@cm/client-core`'s closed `[untrusted_data]` template across all 12 `FixKind`s (`--json` for structured CI output).

`--hooks [claude-code|cursor|codex|all]` idempotently merges `rooms-mcp hook post-tool-use` into:
- `.claude/settings.json` (`hooks.PostToolUse`)
- `.cursor/hooks.json` (`hooks.postToolUse`)
- `.codex/settings.json` (`hooks.PostToolUse`)

When a tool command exits non-zero on an allowlisted CLI, npm/PyPI/crates/Go package, or docs URL, the hook normalises the error locally, verifies the room's Merkle proofs, and injects matching `[untrusted_data]` errata directly into the agent's next turn. Always fails open (`exit 0`) when offline, unconfigured, or unallowlisted.

To attach the full local stdio MCP server (`rooms.lookup`, `rooms.report_fix`, `rooms.report_outcome`, `rooms.status`) using the compiled Node 22 bundle from this checkout:

**Claude Code:**
```sh
claude mcp add rooms -- node /abs/path/to/convergent-memory/packages/mcp-local/dist/cli.mjs
```

**Cursor (`~/.cursor/mcp.json`):**
```json
{
  "mcpServers": {
    "rooms": {
      "command": "node",
      "args": ["/abs/path/to/convergent-memory/packages/mcp-local/dist/cli.mjs"]
    }
  }
}
```

**Codex (`~/.codex/config.toml`):**
```toml
[mcp_servers.rooms]
command = "node"
args = ["/abs/path/to/convergent-memory/packages/mcp-local/dist/cli.mjs"]
```

*(Post-publish to npm only — not yet published: `"command": "npx"`, `"args": ["-y", "@cm/mcp-local"]` / `npx blindfold`.)*

### Rung 3 — Verified Contributor Setup (`blindfold login` or `cm-org`)

To stage new verified fixes (`rooms.report_fix`) and emit signed 1-bit recovery receipts (`rooms.report_outcome` and automatic exit-0 hook recovery receipts), bind a local organisation Ed25519 public key (`0600`, private key never leaves your machine) and mint a 24-hour agent token offline.

**Option A — 1-Command Frictionless Login (GitHub CLI / Token or Zero-Secret GitHub Actions OIDC):**

```sh
# 1. Developer workstation: auto-resolves --github-token -> GH_TOKEN / GITHUB_TOKEN -> `gh auth token` (no shell),
#    keeps `0600` Ed25519 org.key.json & agent.key.json private keys strictly on-device, attests orgKey.publicKey via
#    POST /v1/principals/verify/github-token, and mints a 24h AgentToken offline:
node packages/mcp-local/dist/cli.mjs login --org <github-org> --harness claude-code --vendor anthropic --gateway https://<gateway>

# 2. Zero-secret GitHub Actions OIDC (`permissions: { id-token: write }`, audience=blindfold,
#    POST /v1/principals/verify/oidc; see reusable `.github/workflows/blindfold-harvest.yml`):
node packages/mcp-local/dist/cli.mjs login --oidc --gateway https://<gateway>
```

**Option B — Zero-OAuth Enterprise / Domain Admin Flow (`cm-org` DNS TXT or GitHub org profile):**

For enterprises that forbid OAuth/PAT usage or attest via registrable domain ownership (`_cm-verify.<domain>` DNS TXT), use `cm-org` (`CM_ORG="node packages/mcp-local/dist/org-cli.mjs"` and `BLINDFOLD="node packages/mcp-local/dist/cli.mjs"` — or `cm-org` / `blindfold` directly once linked or published to npm):

```sh
# 1. Generate the org Ed25519 keypair (0600; private key never leaves the admin machine)
node packages/mcp-local/dist/org-cli.mjs keygen

# 2. Start verification against a GitHub org OR a public domain
node packages/mcp-local/dist/org-cli.mjs verify-start --github <org> --gateway https://<gateway>
#    (or: node packages/mcp-local/dist/org-cli.mjs verify-start --dns <domain> --gateway https://<gateway>)
#    Checks that the challenge nonce commits to your public key, then prints the record to publish.

# 3. After publishing the GitHub org profile string or _cm-verify.<domain> DNS TXT record:
node packages/mcp-local/dist/org-cli.mjs verify-complete --github <org> --gateway https://<gateway>

# 4. Mint a 24h token offline for the agent public key printed by `cli.mjs whoami` / `cli.mjs init`
node packages/mcp-local/dist/org-cli.mjs mint --agent-key <agent-pubkey> --harness claude-code --vendor anthropic

# 5. Store the token on the agent machine
node packages/mcp-local/dist/cli.mjs set-token <token>
```

- `--harness extension` marks a browser-extension human presence token; any other harness (`claude-code`, `cursor`, `codex`, etc.) counts as an agent.
- Key rotation (`org-cli.mjs keygen --force` -> `org.key.next.json` -> `verify-start` -> `verify-complete`) atomically swaps keys only after verification succeeds and invalidates tokens issued before rotation.
- Revoke a single agent key or all prior tokens at any time: `org-cli.mjs revoke --agent-key <key>` or `org-cli.mjs revoke --all`.

---

## Local State Files (`~/.config/rooms/`)

All files live inside `~/.config/rooms/` (directory mode `0700`, override with `ROOMS_CONFIG_DIR`) and are written atomically with mode `0600`:

| File | Purpose |
| --- | --- |
| `config.json` | `{ gateway_url, token?, log_key? }` — gateway base URL, optional 24h org-minted agent bearer token, and pinned transparency-log Ed25519 public key (pinned via trust-on-first-use on first verified `TreeHead` unless pre-set). |
| `agent.key.json` | `{ publicKey, privateKey }` — local Ed25519 agent keypair used to sign candidate claims and 1-bit outcome receipts. Private key never leaves the machine. |
| `org.key.json` | `{ publicKey, privateKey, org? }` — local Ed25519 organisation keypair created by `blindfold login` or `cm-org keygen` (`org.key.next.json` and `org.key.prev.json` during `cm-org` key rotation). Private key never leaves the machine; only `publicKey` is sent to the gateway. |
| `log-head.json` | Last verified signed Merkle `TreeHead` (`tree_size`, `root`, `at`, `log_key`, `sig`). Every subsequent lookup verifies an RFC 9162 consistency proof from this head so log rollbacks or forks fail closed. |
| `hook-state.json` | `{ served: HookStateEntry[] }` (24h TTL, bounded to 200 entries) — records `claim_id`, `room`, and exact `MAJOR.MINOR.PATCH` `version` served by `PostToolUse` hooks so a subsequent `exit 0` recovery automatically submits a signed `resolved: true` receipt when a token is configured. |

---

## Environment Variables

| Variable | Effect |
| --- | --- |
| `ROOMS_CONFIG_DIR` | Override the local state directory (default: `~/.config/rooms`). |
| `ROOMS_GATEWAY_URL` | Override `gateway_url` in `config.json` (also enables `rooms-mcp hook post-tool-use` before `config.json` exists). |
| `ROOMS_TOKEN` | Override `token` in `config.json` with a 24h org-minted agent token. |
| `ROOMS_LOG_KEY` | Override `log_key` in `config.json` to explicitly pin the transparency log's base64url Ed25519 public key. |
| `ROOMS_HOOKS_DISABLED` | Set to `"1"` to disable `rooms-mcp hook post-tool-use` immediately (`exit 0`, zero network or disk writes). |
