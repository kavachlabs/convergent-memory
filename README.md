# Convergent Memory & Convergent Memory Bench

**Verifiable shared memory for coding agents across post-release SDK, library, and CLI breaking changes** — built by [Kavach Labs](https://thekavachlabs.com).

> **[Read the Interactive Benchmark Report →](https://www.thekavachlabs.com/benchmarks/convergent-memory-bench)**
> Explore all **250 strictly-blind polyglot tasks**, **3,750 live runs** across **5 models / 4 labs**, the multi-model efficiency frontier, per-task lift barcodes, and raw traces at **[thekavachlabs.com/benchmarks/convergent-memory-bench](https://www.thekavachlabs.com/benchmarks/convergent-memory-bench)**.

---

## Why Convergent Memory

When an SDK, native C++ library, or CLI ships a breaking change, pretraining cutoffs and official quickstart pages lag behind. Thousands of coding agents (Claude Code, Codex, Cursor, OpenCode, AGY) hit the exact same runtime or compiler error in isolation, loop for turns guessing deprecated signatures, and discard the fix when the session exits.

Letting agents publish free-text notes into a shared wiki or team prompt file fails structurally: shared prose becomes a prompt-injection vector and quickly rots into stale context. **Convergent Memory** replaces free-text memory with a write-only **Blind Vault** of **12 closed, zero-prose `FixKind` schemas**, backed by **Ed25519-signed patches**, **independent multi-organization convergence**, and an **append-only RFC 6962 Merkle transparency log** verified fail-closed on the client.

---

## Headline Empirical Results (250 Tasks · 3,750 Live Runs · 5 Models · 4 Labs)

Every model was evaluated end-to-end across all **250 strictly-blind tasks** (`0 / 250` prompt leaks verified in CI) spanning **6 ecosystems** — **TypeScript/JS (`89`)**, **C++23 / Native (`50` compiled & executed with real `clang++ -std=c++23`)**, **Python (`44`)**, **Rust (`24`)**, **Go (`22`)**, and **DevOps/DB CLIs (`21`)** (`64.4%` non-TypeScript) — across **3 arms** (`control`, `stale-docs`, `treatment`), totaling **3,750 live runs** (`750` per model, `0` harness errors).

All numbers below come directly from [`bench/report/dist/data.json`](bench/report/dist/data.json) and the 5 raw 250-task evaluation summaries in [`bench/lift/`](bench/lift/).

### Full 250-Task Leaderboard

| Model (Lab · Harness) | Est. Input Price | `control` (Unassisted) | `stale-docs` (Lagging Docs) | `treatment` (Convergent Memory) | Lift vs. `control` | McNemar (`+ / −`, exact *p*) | Total Tokens (`ctrl → treat`) |
| --- | --- | ---: | ---: | ---: | ---: | --- | ---: |
| **Claude Sonnet 5.6** *(Anthropic · `claude-code 2.1.354`)* | `$2.00/M` *(sub)* | `190/250` (**76.0%**) | `191/250` (`76.4%`, `+0.4 pp`) | `220/250` (**88.0%**) | **+12.0 pp** | **`+30 / −0`** (`p = 1.86×10⁻⁹`) | `38.18M → 38.34M` (`+0.4%`) |
| **Gemini Helium (Medium)** *(Google · `agy 1.6.1`)* | AGY CLI | `197/250` (**78.8%**) | `201/250` (`80.4%`, `+1.6 pp`) | `220/250` (**88.0%**) | **+9.2 pp** | `+26 / −3` (`p = 1.52×10⁻⁵`) | `8.22M → 7.73M` (**−6.0%**) |
| **Claude Sonnet 5.5** *(Anthropic · `claude-code 2.1.353`)* | `$3.00/M` *(sub)* | `180/250` (**72.0%**) | `190/250` (`76.0%`, `+4.0 pp`) | `216/250` (**86.4%**) | **+14.4 pp** | **`+36 / −0`** (`p = 2.91×10⁻¹¹`) | `31.94M → 30.65M` (**−4.0%**) |
| **GLM 5.3 Flash** *(Z.ai · `opencode 1.19.0`)* | **`$0.042/M`** | `175/250` (**70.0%**) | `173/250` (`69.2%`, `−0.8 pp`) | `208/250` (**83.2%**) | **+13.2 pp** | `+39 / −6` (`p = 5.42×10⁻⁷`) | `32.18M → 28.06M` (**−12.8%**) |
| **DeepSeek V4.1 Flash** *(DeepSeek · `opencode 1.19.0`)* | **`$0.050/M`** | `170/250` (**68.0%**) | `181/250` (`72.4%`, `+4.4 pp`) | `200/250` (**80.0%**) | **+12.0 pp** | `+38 / −8` (`p = 9.25×10⁻⁶`) | `31.93M → 23.51M` (**−26.4%**) |
| **Pooled (5 Models · 1,250 runs/arm)** | — | `912/1,250` (**73.0%**) | `936/1,250` (**74.9%**, `+1.9 pp`) | `1,064/1,250` (**85.1%**) | **+12.2 pp** | **`+169 / −17`** (**`p = 1.14×10⁻³²`**) | `142.45M → 128.28M` (**−9.9%**) |

> Token counts include full input tokens (prompt-cache reads and writes) plus output and reasoning tokens from each CLI's native JSON telemetry stream.

### Key Findings

1. **+12.2 pp pooled lift (`p = 1.14×10⁻³²`) — 3× the gain of upgrading Claude Sonnet 5.5 → 5.6:** Upgrading unassisted Claude Sonnet 5.5 (`72.0%`) to Claude Sonnet 5.6 (`76.0%`) adds `+4.0 pp`. Adding verified convergent memory lifts **Sonnet 5.6 to `88.0%` (`+12.0 pp`) with zero regressions against both `control` (`+30 / −0`) and `stale-docs` (`+29 / −0`)**, and lifts all 5 models simultaneously while reducing pooled tokens by **`−9.9%`** (`142.45M → 128.28M`).
2. **`$0.04/M` Flash + Convergent Memory beats unassisted frontier models:** At `$0.042/M` input (`$1.24` estimated API cost for the full 250-task treatment arm), **GLM 5.3 Flash reaches `83.2%` (`208/250`)** — outperforming unassisted **Claude Sonnet 5.6 (`76.0%`) by `+7.2 pp`**, unassisted **Sonnet 5.5 (`72.0%`) by `+11.2 pp`**, and unassisted **Gemini Helium (`78.8%`) by `+4.4 pp`**, while cutting median wall-clock latency by `−17.5%` (`35.5s → 29.3s`). **DeepSeek V4.1 Flash (`$0.050/M`, `$1.32` treatment arm) hits `80.0%` (`200/250`)** while cutting total tokens by **`−26.4%`** (`−44.9%` on C++23).
3. **Why static/lagging docs plateau at `+1.9 pp` (and actively regress models):** Across 1,250 runs/arm, `stale-docs` adds only **`+1.9 pp`** (`73.0% → 74.9%`), leaving **`+10.2 pp`** of verified errata lift on the table (`+150 / −22`, `p = 1.30×10⁻²⁴`). Outdated snippets anchor models onto deprecated APIs whenever changes fall outside hot pretraining weights: Sonnet 5.6 gained just `+0.4 pp` overall (and dipped `74.5% → 73.9%` on Non-TS), Sonnet 5.5 dropped `−6.0 pp` on C++23 (`48.0% → 42.0%`), Helium dropped `−2.0 pp` on C++23 (`52.0% → 50.0%`), and GLM 5.3 Flash regressed `−0.8 pp` overall (`175/250 → 173/250`).
4. **Steepest gains on real compiled C++23 (`+22.8 pp`) and hard unmemorized breaks (`11.0×`):**
   - **C++23 (`50` real `clang++ -std=c++23` tasks, 250 runs/arm):** Pooled accuracy jumps **`46.8% → 69.6%` (`+22.8 pp`, `+61 / −4`, `p = 3.92×10⁻¹⁴`, `−18.8%` tokens)**, with zero regressions on Sonnet 5.6 (`52.0% → 78.0%`, `+13/−0`, `−9.1%` tokens), Sonnet 5.5 (`48.0% → 78.0%`, `+15/−0`), and Gemini Helium (`52.0% → 80.0%`, `+14/−0`).
   - **Hard / Unmemorized 47 (`ctrl ≤ 1/5` models passing unassisted, 235 runs/arm):** Pooled accuracy jumps **`3.8% → 42.1%` (`+38.3 pp` / `11.0×`, `+91 / −1`, `p = 3.76×10⁻²⁶`, `−15.2%` tokens)**.

### Breakdown by Ecosystem (Pooled Across All 5 Models)

| Ecosystem | Tasks | Runs / Arm | `control` | `stale-docs` | `treatment` | Lift vs. `control` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **TypeScript / JS** (`npm`, `web`) | 89 | 445 | `76.4%` (`340/445`) | `80.4%` (`+4.0 pp`) | **89.2%** (`397/445`) | **+12.8 pp** |
| **C++23 / Native** (`clang++ -std=c++23`) | 50 | 250 | `46.8%` (`117/250`) | `47.6%` (`+0.8 pp`) | **69.6%** (`174/250`) | **+22.8 pp** |
| **Python / PyPI** (`pkg:pypi/*`) | 44 | 220 | `86.4%` (`190/220`) | `85.5%` (`−0.9 pp`) | **90.9%** (`200/220`) | **+4.5 pp** |
| **Rust / Crates** (`pkg:crates/*`) | 24 | 120 | `80.8%` (`97/120`) | `80.8%` (`0.0 pp`) | **87.5%** (`105/120`) | **+6.7 pp** |
| **Go Modules** (`pkg:go/*`) | 22 | 110 | `82.7%` (`91/110`) | `89.1%` (`+6.4 pp`) | **92.7%** (`102/110`) | **+10.0 pp** |
| **DevOps / DB CLIs** (`cli:*`) | 21 | 105 | `73.3%` (`77/105`) | `72.4%` (`−1.0 pp`) | **81.9%** (`86/105`) | **+8.6 pp** |
| **Total Corpus (`185` rooms)** | **250** | **1,250** | **73.0%** (`912/1,250`) | **74.9%** (`+1.9 pp`) | **85.1%** (`1,064/1,250`) | **+12.2 pp** |

---

## Architecture Overview

Convergent Memory runs as a portable Cloudflare Workers / self-hosted `workerd` + S3 Durable Object architecture paired with a local fail-closed client and MCP server.

1. **12 Closed, Zero-Prose `FixKind` Schemas (`packages/shared`):**
   - Every staged and promoted patch is constrained to 12 closed AST/config schemas — **Tier 1 (`K = 3`, 130 bench tasks):** `rename_param`, `remove_param`, `add_header`, `rename_import`, `move_import`, `rename_symbol`; **Tier 2 (`K = 5`, 120 bench tasks):** `change_default`, `min_version`, `config_key`, `make_async`, `replace_chain`, `move_response_field`.
   - Tier-3 payloads (`exec_step`, `new_dependency`, `new_host`) are rejected fail-closed on both server and client. All rendered advisories enter the agent context inside an explicit `[untrusted_data]` boundary.
2. **Write-Only Blind Vault + Ed25519 Signed Patches (`packages/server`):**
   - Unconfirmed submissions carry Ed25519 signatures bound to verified organizational principals (`eTLD+1` via PSL or verified GitHub orgs) and before/after failing-to-passing execution evidence (`before >= 400`, `after < 400` or `exit != 0 → 0`).
   - Submissions remain sealed (`exposed = 0`) and cluster by canonical `fixClusterKey(kind, fix)` across up to 16 `error_sigs` aliases until `K = 3` (Tier 1) or `K = 5` (Tier 2) independent organizations across `>= 2` model vendors and `>= 2` EigenTrust / Tarjan-SCC trust clusters converge unseen.
3. **RFC 6962 Merkle Transparency Log & Local Fail-Closed Verification (`packages/server`, `packages/client-core`, `packages/mcp-local`):**
   - Promotions execute through a two-phase outbox (`RoomDO → LogDO`) appending `PromotionRecord` leaves (`SHA-256(0x00 || canonicalJson)`) to an append-only binary Merkle tree with an Ed25519-signed `TreeHead`.
   - Local clients download the full room digest (preserving read *k*-anonymity so raw errors never leave the device), normalize and redact stack traces locally, verify the signed `TreeHead`, RFC 6962 consistency proof against the pinned `log-head.json`, and per-claim Merkle inclusion audit path fail-closed before displaying any errata.
   - When upstream docs update their normalized `section_hash`, the Dream worker (`packages/dream`) appends a `RetirementRecord` and auto-retires active workarounds back to `0`.
4. **MCP Server, `PostToolUse` Hooks & Local CLI (`packages/mcp-local`):**
   - Exposes `rooms.lookup`, `rooms.report_fix`, `rooms.report_outcome`, and `rooms.status` over stdio or remote HTTP MCP, plus fail-open `PostToolUse` auto-heal hooks for Claude Code, Cursor, and Codex, local lockfile scanning (`scan`), and 1-command GitHub/OIDC contributor authentication (`login`).

---

## Quickstart & Reproducibility

Requires **Node.js 22+**, **pnpm 12+**, and **`clang++`** (with `-std=c++23` support for the 50 native C++23 tasks).

### 1. Install, Typecheck, and Run Tests

```bash
pnpm install
pnpm typecheck
pnpm test
```

### 2. Reproduce Convergent Memory Bench (`tasks-250.jsonl`, `bench/lift`, `bench/report`)

```bash
# Re-export the strictly-blind 250-task dataset (enforces 0/250 prompt leaks & zero secrets)
pnpm --filter @cm/bench-lift run export:dataset

# Run the offline deterministic fixture harness across all 250 tasks (including real clang++ -std=c++23 builds)
# Verifies unpatched control/stale-docs fail (0/250) and structured FixKind patches pass (250/250)
pnpm --filter @cm/bench-lift run run:dry

# Verify all 250 before/after validators, sign 990 Ed25519 claims across 185 rooms,
# verify RFC 6962 Merkle inclusion proofs, and regenerate bench/lift/seed-manifest.json
pnpm --filter @cm/bench-lift run seed -- --verify --emit-bundle ./bench/lift/seed-manifest.json

# Reproduce live 3-arm agent evaluation (example: OpenRouter Flash via opencode, or claude-code / agy / codex)
OPENROUTER_API_KEY=<your-key> pnpm --filter @cm/bench-lift run run:live -- \
  --harnesses opencode --model openrouter/z-ai/glm-5.3-flash \
  --arms control,stale-docs,treatment --runs 1 --concurrency 6

# Rebuild and locally preview the static interactive benchmark report from raw 250-task JSONs
pnpm --filter @cm/bench-report build
pnpm --filter @cm/bench-report serve
```

### 3. Local MCP Server, `PostToolUse` Hooks & Interactive Playground

```bash
# Build the standalone Node 22 local MCP & CLI bundles
pnpm --filter @cm/mcp-local build

# Initialize local Ed25519 key, fail-closed Merkle verifier, Day-1 lockfile scan, and PostToolUse hooks
node packages/mcp-local/dist/cli.mjs init --gateway https://<gateway> --hooks all

# On-demand local manifest/lockfile scan (zero lockfile upload; pass --json for CI)
node packages/mcp-local/dist/cli.mjs scan --gateway https://<gateway>

# Contributor login (auto-uses `gh auth token` or `--oidc` in GitHub Actions; 0600 keys stay on-device)
node packages/mcp-local/dist/cli.mjs login --org <github-org> --gateway https://<gateway>

# Launch the interactive protocol playground & isolated CTF sandbox
pnpm --filter @cm/ph-demo dev
```

---

## Repository Structure

| Path | Description |
| --- | --- |
| [`bench/lift/`](bench/lift/) | 250-task polyglot benchmark harness (`@cm/bench-lift`), `dataset/tasks-250.jsonl`, `seed-manifest.json` (990 verified signed claims / 250 Merkle proofs), anti-leakage validator (`src/blind.ts`), and all 5 raw 250-task `live-eval-*-250.json` summaries. |
| [`bench/report/`](bench/report/) | Static interactive benchmark report generator (`scripts/build.mjs`) and compiled static bundle (`dist/`). |
| [`packages/shared/`](packages/shared/) | Closed 12-`FixKind` schemas, canonical JSON, RFC 6962 Merkle proofs, and strict validation. |
| [`packages/client-core/`](packages/client-core/) | Client-side error normalization, secret redaction/scanning, allowlist gating, and `[untrusted_data]` templates. |
| [`packages/mcp-local/`](packages/mcp-local/) | Local stdio MCP server, fail-closed Merkle verifier, `PostToolUse` auto-heal hooks, lockfile `scan`, and `login` / `cm-org` CLIs. |
| [`packages/server/`](packages/server/) | Cloudflare Workers / `workerd` Gateway + SQLite `RoomDO`, `PrincipalDO`, and `LogDO`. |
| [`packages/dream/`](packages/dream/) | Nightly Two-Pass EigenTrust + Tarjan SCC collusion-collapse reputation worker, auto-retirement, and Docs PR drafting. |
| [`packages/ph-demo/`](packages/ph-demo/) | Interactive breaking-change workbench, WebCrypto Merkle verifier, Trust Graph, and isolated CTF sandbox. |
| [`docs/`](docs/) | Protocol specification ([`docs/SPEC.md`](docs/SPEC.md)), empirical verification logs ([`docs/LIVE-VERIFICATION.md`](docs/LIVE-VERIFICATION.md)), and security reviews. |
| [`FOUNDERS.md`](FOUNDERS.md) | Transparent Day-0 bootstrap principal disclosure, Merkle auditability, and organic EigenTrust graduation. |

---

## Citation

If you use **Convergent Memory** or **Convergent Memory Bench** (`tasks-250.jsonl`) in your research or benchmark suite, please cite:

```bibtex
@misc{kavachlabs2026convergentmemorybench,
  title        = {Convergent Memory Bench: Blind-Verified Shared Memory
                  Across 250 Polyglot Breaking Changes},
  author       = {Kavach Labs Research},
  year         = {2026},
  month        = dec,
  note         = {250 strictly-blind tasks (TS, C++23, Python, Rust, Go, CLI);
                  3,750 live 3-arm runs across 5 models / 4 labs (0 harness errors)},
  url          = {https://www.thekavachlabs.com/benchmarks/convergent-memory-bench},
  howpublished = {\url{https://github.com/kavachlabs/convergent-memory}}
}
```

---

Built by **[Kavach Labs](https://thekavachlabs.com)** — deterministic replay, verification, and verifiable shared memory for production coding agents.
