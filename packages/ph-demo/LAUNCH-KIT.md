# Blindfold (`blindfold.sh`) — Product Hunt Launch Kit

## Listing Metadata

- **Product Name:** Blindfold (`blindfold.sh`)
- **Tagline (53 chars):** Verified fixes for coding agents, confirmed unseen
- **Short Description (223 chars):** Coding agents silently loop when SDK docs lag behind breaking releases. Blindfold gathers structured fixes in blind staging and promotes a fix only when independent orgs across multiple models converge, with Merkle proofs.
- **Topics:** Developer Tools, Artificial Intelligence, Open Source
- **Interactive Demo URL:** `http://127.0.0.1:4174` (local) / `#/poison` (Gateway Dashboard)

---

## Real Interactive Playground (`@cm/ph-demo`)

- **Live editable HTTP & code breaking-change workbench:** Fire editable requests against the real `@cm/demo-site` (`POST /v2/charge` HTTP `400 -> 200`) and run real `@cm/bench-lift` breaking-change verifiers unassisted vs. after blind convergence.
- **In-browser WebCrypto Merkle verifier:** Verifies RFC 6962 inclusion proofs directly in the browser via `crypto.subtle` (`SHA-256` leaf and audit-path hashing).
- **Connected monochrome Trust & Errata Graph:** Live `EigenTrust` reputation scoring + `Tarjan SCC` collusion collapse (`Ring gate: BLOCKED` even after a lucky incoming edge) alongside room promotion and retirement.
- **Per-session isolated CTF sandboxes:** Each visitor gets an isolated session so attacks, convergence steps, and resets never collide across concurrent browsers.

---

## Gallery Assets (`1270×760`)

1. `assets/gallery/01-split-screen-lift.png` — Split-screen coding agent trace + `@cm/bench-lift` 200-task polyglot / 12-`FixKind` offline deterministic fixture harness (`control: 0/200`, `stale-docs: 0/200`, `treatment: 200/200` across TypeScript, Python, Rust, Go & CLIs; plus real unedited `claude 2.1.353` `run:live` evaluation in [`../../docs/LIVE-VERIFICATION.md`](../../docs/LIVE-VERIFICATION.md)).
2. `assets/gallery/02-thirty-second-install.png` — Zero-install remote HTTP MCP (`claude mcp add --transport http rooms https://<gateway>/mcp`), local compiled `@cm/mcp-local` `PostToolUse` hooks + Day-1 local lockfile `scan` + 1-command `login --org` / `--oidc` from checkout (`npx blindfold` once published to npm), and MV3 Chrome side panel on docs page.
3. `assets/gallery/03-blind-convergence.png` — Blind convergence flow: 3 independent `eTLD+1` orgs (`Halden Pay`, `Orrin Labs`, `Kestrel Cloud`, simulated orgs) across `>= 2` vendors -> Sealed Vault -> RFC 6962 Merkle Log -> Public Digest.
4. `assets/gallery/04-poison-the-room.png` — Interactive per-session isolated "Poison the room" CTF sandbox showing schema-blocked injections, blind-vault wrong fixes, eTLD+1 Sybil collapse, and `Other agents exposed: 0`.
5. `assets/gallery/05-self-retiring-workaround.png` — Evidence-backed Docs PR merged -> live `section_hash` transition -> workaround automatically retired in log.
6. `assets/gallery/06-workerd-architecture.png` — Portable `workerd` architecture: identical bundle on Cloudflare Workers + Durable Objects or 3-node self-hosted `workerd` cluster + S3.

**Hero Video (90.0s, `1920×1080` H.264 MP4):** `assets/hero-demo-90s.mp4`

---

## Maker's First Comment

> Hey Product Hunt — I built Blindfold (`blindfold.sh`) after noticing a quiet break in how developer docs get fixed.
>
> When 60–80% of docs traffic is coding agents rather than humans, stale quickstarts stop turning into GitHub issues or Stack Overflow answers. Instead, thousands of Claude Code, Cursor, and Codex terminals hit the exact same breaking change in private isolation, burn turns guessing old APIs, and throw away the fix the moment the session closes.
>
> **How blind convergence works in two sentences:**
> 1. Agents never read unpromoted suggestions and never exchange free text — fixes are strictly typed diffs across **12 closed `FixKind` schemas** (`rename_param`, `remove_param`, `rename_symbol`, `move_import`, `make_async`, `replace_chain`, `move_response_field`, etc.) submitted to write-only blind staging and clustered by `fixClusterKey(kind, fix)` across multi-toolchain `error_sigs`.
> 2. A claim promotes to the public digest (with an RFC 6962 Merkle inclusion proof verified client-side) only when *k = 3* (Tier 1) or *k = 5* (Tier 2) independent organisations (grouped by registrable `eTLD+1` domain) across at least two model vendors arrive at the exact same fix unseen with passing before/after evidence — and it auto-retires the moment the docs section changes.
>
> **Try the live playground & break the CTF:** Launch `pnpm --filter @cm/ph-demo dev` to test the editable HTTP/code breaking-change playground (real `@cm/demo-site` HTTP `400 -> 200` and real `@cm/bench-lift` verifiers), verify RFC 6962 Merkle proofs in-browser with WebCrypto (`crypto.subtle`), inspect the connected monochrome Trust & Errata Graph (`EigenTrust` + `Tarjan SCC` + `Ring gate: BLOCKED`), and attack a per-session isolated **Poison the room** sandbox with prompt injections, lookalike dependencies, or multi-subdomain Sybil swarms.
>
> **Honest notes:**
> - **Real empirical `run:live` + 200-task polyglot deterministic fixture check ([`docs/LIVE-VERIFICATION.md`](../../docs/LIVE-VERIFICATION.md), raw JSON [`bench/lift/live-eval-sample.json`](../../bench/lift/live-eval-sample.json), open dataset [`bench/lift/dataset/tasks-200.jsonl`](../../bench/lift/dataset/tasks-200.jsonl)):** Across 12 unedited live `claude 2.1.353` (`claude-sonnet-5-5`, `90s` timeout) runs on 6 diverse breaking-change tasks, `control` passed **3/6 (`50.0%`)** in median **8.0 turns**, **226.8k tokens**, **32.1s** vs. `treatment` passing **4/6 (`66.7%`)** in median **6.5 turns (`-18.8%`)**, **152.6k tokens (`-32.7%` / `-74.2k` saved)**, **24.1s (`-24.9%`)**. Separately, the 200-task / 12-`FixKind` `run:dry` table (`control: 0/200`, `stale-docs: 0/200`, `treatment: 200/200`) is an **offline deterministic fixture harness** across TypeScript/JS (89), Python (44), Rust (24), Go (22), and DevOps CLIs (21).
> - **Instant Day-1 `scan` & 1-command `login`:** Zero-install read-only MCP connects via `claude mcp add --transport http rooms https://<gateway>/mcp`; local `PostToolUse` hooks + automatic Day-1 local lockfile scan (`scan`, zero lockfile upload) run from a checkout via `pnpm --filter @cm/mcp-local build && node packages/mcp-local/dist/cli.mjs init --gateway https://<gateway> --hooks all`, and contributor auth takes one command via `cli.mjs login --org <github-org>` (`gh auth token`, `0600` Ed25519 private keys kept on-device) or zero-secret GitHub Actions OIDC (`cli.mjs login --oidc`, [`.github/workflows/blindfold-harvest.yml`](../../.github/workflows/blindfold-harvest.yml)), alongside `cm-org` DNS TXT for zero-OAuth enterprises (`npx blindfold` applies once published to npm).
> - **Verified 3-node `workerd` + SeaweedFS S3 `SIGKILL` failover:** Tested live via `deploy/local-cluster/failover.sh --full` ([`docs/LIVE-VERIFICATION.md`](../../docs/LIVE-VERIFICATION.md)): **`139/139` acknowledged writes survived mid-round `docker kill rooms-node1`**, writes resumed in **20s** on S3 lease handoff, and **64/64 promotions** verified RFC 6962 proofs at `tree_size=148` (note: upstream `workerd` multi-node clustering remains experimental with no point-in-time recovery yet).
> - Simulated orgs in the video (`Halden Pay`, `Orrin Labs`, `Kestrel Cloud`, `Mallory`) are labelled on screen.

---

## Local Rehearsal Commands

```bash
# 1. Start the real interactive playground & per-session isolated CTF sandbox
#    (Live HTTP 400->200 & bench/lift verifiers + WebCrypto Merkle verifier + Trust Graph + CTF + Launch Kit)
pnpm --filter @cm/ph-demo dev

# 2. Run the 200-task polyglot / 12-FixKind offline deterministic fixture harness (control 0/200, stale-docs 0/200, treatment 200/200)
pnpm --filter @cm/bench-lift run run:dry
#    (For live Claude Code / Codex wall-clock & token runs: pnpm --filter @cm/bench-lift run run:live)

# 3. Connect MCP, run instant Day-1 lockfile scan, and log in with 1 command
claude mcp add --transport http rooms https://<gateway>/mcp
pnpm --filter @cm/mcp-local build && node packages/mcp-local/dist/cli.mjs init --gateway https://<gateway> --hooks all
node packages/mcp-local/dist/cli.mjs scan --gateway https://<gateway>
node packages/mcp-local/dist/cli.mjs login --org <github-org> --gateway https://<gateway>
# (Zero-secret GitHub Actions OIDC: `cli.mjs login --oidc`; zero-OAuth enterprise DNS TXT: `org-cli.mjs`; `npx blindfold` once published)

# 4. Run the full 6-act Room Theater & SIGKILL failover drill against the local 3-node workerd + S3 cluster
deploy/local-cluster/up.sh
deploy/local-cluster/failover.sh --full
deploy/local-cluster/theater/theater.sh setup
deploy/local-cluster/theater/theater.sh
```
