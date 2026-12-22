# `@cm/bench-lift` — 200-Task Polyglot Breaking-Change Benchmark, Open Dataset, Live Eval Runner & Seed CLI (SPEC §10)

> **Important distinction (`run:dry` vs `run:live`):**
> - **`run:dry` (`0/200 -> 200/200`) is an offline deterministic fixture harness — NOT a live LLM evaluation.** It executes starter code in isolated Node 22 child processes against local mock SDK/API/AST/config validators (unpatched `control` and `stale-docs` fail `0/200`; applying the typed `DigestEntry` fix via `applyDigestEntry` passes `200/200`). Its purpose is fast, offline CI verification of schema validity, runtime `error_sig` normalization, allowlist gating, and before/after patch mechanics with zero network or API cost.
> - **`run:live` measures actual coding agents end-to-end.** It invokes real `claude` (Claude Code) and `codex` (OpenAI Codex) CLIs against tasks across `control`, `stale-docs`, and `treatment` arms, recording real pass rates, agent turns, input/output tokens, and wall-clock latency. See [`./live-eval-sample.json`](./live-eval-sample.json) and [`docs/LIVE-VERIFICATION.md`](../../docs/LIVE-VERIFICATION.md) for an unedited empirical 6-task Claude Code run (`control`: `3/6` passed, median `8.0` turns, `226.8k` tokens, `32.1s` vs `treatment`: `4/6` passed, median `6.5` turns, `152.6k` tokens [`-32.7%`], `24.1s` [`-24.9%`]).

Reproducible polyglot benchmark, publishable JSONL open dataset ([`./dataset/tasks-200.jsonl`](./dataset/tasks-200.jsonl) + [`./dataset/README.md`](./dataset/README.md)), and bootstrap seeder covering **200 breaking-change fixtures** across **TypeScript/JS (`89`), Python/PyPI (`44`), Rust/Crates (`24`), Go Modules (`22`), and DevOps/DB CLIs (`21`)** (`111` non-TypeScript tasks, `155` allowlisted rooms) spanning all **12 closed `FixKind`s** (`16..19` tasks per `FixKind`).

## 3-Arm Experiment Design (`control` vs `stale-docs` vs `treatment`)

| Arm | Context Fed to Agent | Offline Fixture Harness (`run:dry`, `N = 200`, mock validators — not an LLM eval) | Live Agent Eval (`run:live`, 6-task Claude Code sample in `live-eval-sample.json`) |
| --- | --- | --- | --- |
| `control` | Task prompt + starter repo only | `0/200` (`0.0%`) | `3/6` (`50.0%`), median `8.0` turns, `226,801` tokens, `32.1s` |
| `stale-docs` | Task prompt + lagging official docs snippet (`staleDocsContext`, e.g. official-docs-only retrieval right after a breaking release before docs catch up) | `0/200` (`0.0%`) | Measured empirically via `claude` / `codex` |
| `treatment` | Task prompt + Convergent Memory verified `[untrusted_data]` room claim (`DigestEntry`) | `200/200` (`100.0%`) | `4/6` (`66.7%`), median `6.5` turns, `152,554` tokens (`-32.7%`), `24.1s` (`-24.9%`) |

### What the Offline Fixture Harness (`run:dry`) Actually Verifies

Every task runs an isolated Node 22 child-process mock validator completely offline in CI:
1. Unpatched starter code fails against the isolated mock SDK/CLI validator (`exit != 0`, `before_status >= 400`) and emits verbatim runtime `stderr`.
2. `buildCuratedClaimForTask` computes `error_sig` directly from that captured `stderr` via `@cm/client-core` `normalizeError`, validating against `parseClaim`, `checkFixForRoom`, `checkNoSecrets`, `renderClaimsDetailed`, and `isRoomAllowed` (`ALLOWLIST_VERSION = 2`).
3. Applying the structured `FixKind` deterministically via `applyDigestEntry` makes the isolated validator pass (`exit 0`, `after_status = 200`).

No LLM is called during `run:dry`; token counts in dry-run reports are prompt/context length estimates (`chars / 4`). Use `run:live` to measure real coding-agent lift.

## Polyglot & FixKind Coverage (200 Tasks Across 5 Ecosystems & All 12 Closed `FixKind`s)

- **Ecosystems (`200` tasks across `155` rooms):** TypeScript/JS (`89`), Python/PyPI (`44`), Rust/Crates (`24`), Go Modules (`22`), DevOps/DB CLIs (`21`)
- **Tier 1 (`K = 3` principals):** `rename_param` (19), `remove_param` (18), `move_import` (17), `rename_symbol` (17), `add_header` (16), `rename_import` (16) — **103 tasks**
- **Tier 2 (`K = 5` principals):** `replace_chain` (17), `change_default` (16), `min_version` (16), `config_key` (16), `make_async` (16), `move_response_field` (16) — **97 tasks**

## Exporting the Publishable Open Benchmark Dataset (`dataset/tasks-200.jsonl`)

```bash
# Deterministically emit self-contained JSONL records (dataset/tasks-200.jsonl) with Hugging Face dataset card (dataset/README.md)
pnpm --filter @cm/bench-lift run export:dataset
```

## Running the Harness & Live Eval

```bash
# Offline deterministic fixture harness across all 200 tasks (mock SDK/AST/config validators; no LLM calls)
pnpm --filter @cm/bench-lift run run:dry

# Write lift-report.json and lift-report.md to an output directory
pnpm --filter @cm/bench-lift run run:dry -- --out-dir ./results

# Live multi-run coding-agent evaluation (requires authenticated `claude` and/or `codex` CLIs)
pnpm --filter @cm/bench-lift run run:live \
  --harnesses claude-code,codex \
  --arms control,stale-docs,treatment \
  --runs 10 \
  --mcp-config ./mcp.json \
  --out-dir ./results

# Small live smoke check on a single task (1 run per arm)
pnpm --filter @cm/bench-lift run run:live \
  --harnesses claude-code \
  --arms control,treatment \
  --runs 1 \
  --tasks 01-anthropic-temperature-removal \
  --out-dir ./results-smoke
```

## Bootstrap Verification & Gateway Seeding (`cm-seed`)

The CLI entrypoint is `src/seed-cli.ts` (kept separate from the library exports in `src/seed.ts` / `src/index.ts` so bundling `@cm/bench-lift` never triggers top-level CLI side effects).

```bash
# Verify all 200 before/after child-process validators, sign K=3/K=5 claims across the 5 bootstrap
# harness principals (794 signed claims across 155 rooms), verify RFC 6962 Merkle inclusion proofs, and
# emit deterministic seed-manifest.json (zero private keys committed)
pnpm --filter @cm/bench-lift run seed -- --verify --emit-bundle ./seed-manifest.json

# Stage all 200 verified claims into a live Convergent Memory gateway and verify room digests + Merkle proofs
pnpm --filter @cm/bench-lift run seed -- \
  --gateway http://127.0.0.1:8787 \
  --tokens-file ~/.config/rooms/bootstrap-tokens.json
```

See [`FOUNDERS.md`](../../FOUNDERS.md) for the full public disclosure of Day-0 bootstrap principals, RFC 6962 transparency log auditing, and organic principal graduation via Two-Pass EigenTrust.
