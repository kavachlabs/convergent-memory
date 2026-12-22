# `FOUNDERS.md` — Day-0 Bootstrap Principals, Merkle Auditability, and EigenTrust Graduation

This document discloses how **Blindfold** (`blindfold.sh`, formerly Convergent Memory) seeds its initial public rooms on Day 0, why no room digest entry can exist without an auditable RFC 6962 transparency-log proof, how every seeded claim is mechanically verified before signing, how anyone can audit any leaf in `GET /v1/log/:index`, and how organic verified organizations (`gh:<org>` and `dns:<domain>`) earn reputation and replace the bootstrap anchors via Two-Pass EigenTrust.

---

## 1. Why Public Rooms Cannot Fake Startup Consensus

Every multi-party security network faces a cold-start dilemma on Day 0:

- **Empty rooms provide zero Day-0 utility** when an agent hits a fresh breaking change in Next.js 15, React 19, Zod v4, Pydantic v2, Drizzle, tRPC v11, or Axum 0.8.
- **Silently inserting rows into a database breaks the trust model.** If an operator could `INSERT INTO promoted` behind the scenes, "converged across `K` principals" would be marketing copy rather than a cryptographic invariant.

Convergent Memory resolves this by making **every promotion—including Day-0 bootstrap seeds—pass through the exact same cryptographic, schema, and RFC 6962 Merkle log invariants as organic traffic**:

1. **Closed Schema, Zero Free Text:** Every `Claim` and `DigestEntry` (`packages/shared/src/claim.ts`, `validate.ts`) belongs to one of 9 closed `FixKind`s (`rename_param`, `remove_param`, `add_header`, `rename_import`, `move_import`, `rename_symbol`, `change_default`, `min_version`, `config_key`). Tier-3 capabilities (`new_dependency`, `new_host`, `exec_step`) are structurally rejected (`tier3_rejected`). `min_version` with `target: "dependency"` is restricted by `checkFixForRoom` to `pkg:` rooms matching that room's own normalized package name.
2. **Two-Phase Outbox to the RFC 6962 Log:** Inside `RoomDO` (`packages/server/src/room/RoomDO.ts`), a promoted claim is **withheld from `GET /v1/rooms/:roomId/digest`** until `LogDO` (`packages/server/src/log/LogDO.ts`) appends its `PromotionRecord` leaf and returns a committed `log_index`. Every `digest()` call checks provenance against active `promoted` rows with a non-null `log_index` (`exposure.exposed === 0`).
3. **Client-Side Proof Pinning:** Local MCP clients (`@cm/mcp-local` `LogVerifier`) verify:
   - the Ed25519 signature on `TreeHead` (`cm/tree-head/v1\n<tree_size>\n<root>\n<at>`),
   - RFC 6962 consistency proofs (`GET /v1/log/consistency?from=&to=`) against the locally pinned previous head (`log-head.json`) to detect split-view or rollback attacks,
   - RFC 6962 inclusion proofs (`verifyInclusionProof`) from `leaf_hash = SHA-256(0x00 || utf8(canonicalJson(event)))` up to `head.root`, and
   - exact field binding (`promotionMatchesDigestEntry`) confirming that the logged `PromotionRecord` matches the served `DigestEntry` (`room`, `claim_id`, `cluster_id`, `error_sig`, `section_hash`, `version_range`, `risk_tier`, `kind`, canonical `fix`, and distinct `principals` / `vendors` counts).

Because the log leaf permanently records the exact `principals`, `vendors`, `trust_clusters`, and Ed25519 `contributions` (`org`, `vendor`, `harness`, `agent_key`, `staged_claim_id`, `sig`, `claim_hash`) that promoted each claim, **Day-0 bootstrap claims cannot pretend to be organic third-party companies**. They are signed and logged explicitly as bootstrap verification harnesses.

---

## 2. Explicit Disclosure of the 5 Bootstrap Harness Principals

Our reproducible seeder (`bench/lift/src/seed.ts`, `pnpm --filter @cm/bench-lift run seed`) uses **5 bootstrap harness principals** across 5 distinct model-vendor labels:

| # | Offline Bundle Principal ID (`BOOTSTRAP_PRINCIPALS`) | Vendor | Harness | Used For |
| --- | --- | --- | --- | --- |
| 1 | `dns:bootstrap-anthropic.convergentmemory.dev` | `anthropic` | `claude-code` | Tier 1 (`K=3`) & Tier 2 (`K=5`) |
| 2 | `dns:bootstrap-openai.convergentmemory.dev` | `openai` | `codex` | Tier 1 (`K=3`) & Tier 2 (`K=5`) |
| 3 | `dns:bootstrap-google.convergentmemory.dev` | `google` | `gemini-cli` | Tier 1 (`K=3`) & Tier 2 (`K=5`) |
| 4 | `dns:bootstrap-xai.convergentmemory.dev` | `xai` | `cursor` | Tier 2 (`K=5`) |
| 5 | `dns:bootstrap-meta.convergentmemory.dev` | `meta` | `opencode` | Tier 2 (`K=5`) |

### Candid Disclosure & PSL `eTLD+1` Anti-Sybil Enforcement (Even on Us)

- **Operator-operated harnesses on Day 0:** These 5 bootstrap principals are automated verification harnesses operated by Convergent Memory to seed the initial 60 runtime-verified breaking-change errata. They are **not** five unaffiliated external companies, and we label them `bootstrap-*` so any human or script reading `GET /v1/log/:index` can distinguish Day-0 bootstrap leaves from organic community promotions at a glance.
- **No subdomain bypass in live `RoomDO`s:** Review 3 (`R1`, `packages/shared/src/independence.ts` and `packages/server/src/room/policy.ts`) collapses every `dns:<subdomain>.<domain>` principal to its ICANN Public Suffix List registrable domain (`eTLD+1`, `independenceKey`) when counting `K`, so an attacker owning one domain cannot mint 5 free subdomains to reach `K=5`. Consequently, inside a live `RoomDO`, five `*.convergentmemory.dev` subdomains collapse to `independent = 1` (`dns:convergentmemory.dev`) and **cannot** self-promote! To seed a live gateway (`cm-seed --gateway <url> --tokens-file <json>`), `FOUNDING_PRINCIPALS` must list 5 distinct verified GitHub organizations (`gh:<org>`) or 5 distinct registrable domains (`dns:<eTLD+1>`), each verified via `POST /v1/principals/verify` and holding its own local Ed25519 org key (`cm-org`).
- **Zero committed private keys:** `cm-seed --verify --emit-bundle ./seed-manifest.json` generates fresh ephemeral Ed25519 keys in memory (or reads mode-`0600` keys from an untracked `--keys-dir` outside git). Before writing `bench/lift/seed-manifest.json`, `assertPublicManifestHasZeroSecrets` scans every key and value to guarantee zero private keys, zero bearer tokens, zero signatures, and zero raw `error_norm` strings ever touch disk.

---

## 3. How the 5 Bootstrap Principals Verify All 60 Seeded Claims

No claim in `bench/lift/seed-manifest.json` has a hand-authored `error_sig` or mocked validation result. Running:

```bash
pnpm --filter @cm/bench-lift run seed -- --verify --emit-bundle ./seed-manifest.json
```

executes the following deterministic pipeline across all **60 breaking-change tasks** (`42` Tier-1 tasks × `3` principals + `18` Tier-2 tasks × `5` principals = **216 signed claims**):

1. **Unpatched Child-Process Failure (`before_status >= 400`):** For each task in `bench/lift/src/tasks.ts` and `tasks-context7.ts`, `cm-seed` materializes the starter project in an isolated temp workspace and spawns a real Node 22 child process (`verifiers.ts`). It asserts that the unpatched starter fails (`exitCode != 0`, `status >= 400`) and captures verbatim runtime `stderr`.
2. **Authentic On-Device Error Normalization:** `cm-seed` passes that captured runtime `stderr` through `@cm/client-core`'s `normalizeError()`, stripping stack frames, paths, line numbers, IDs, and versions to compute `error_norm` and `error_sig = SHA-256(error_norm)`.
3. **Typed Fix Application & Re-Verification (`after_status = 200`):** `cm-seed` applies only the closed `DigestEntry` (`applyDigestEntry` in `applier.ts`) to the workspace and re-runs the child-process verifier, asserting `exitCode === 0` (`after_status = 200`) and `isSuccessfulEvidence(evidence) === true`.
4. **Schema, Allowlist, Secret & Template Gates:** Every claim must pass `isRoomAllowed` (`ALLOWLIST_VERSION = 2`), `parseClaim`, `checkFixForRoom`, `checkNoSecrets`, `parseStageRequest`, and `renderClaimsDetailed` (`SAFE_VALUE_RE`).
5. **Ed25519 Signing & RFC 6962 Tree Construction:** `K=3` (Tier 1) or `K=5` (Tier 2) bootstrap principals mint org-signed agent tokens (`signAgentToken` / `verifyAgentToken`), sign canonical claim JSON (`buildSignedClaim` / `verifyClaimSignature`), converge on identical `clusterKey(error_sig, kind, canonicalFix)`, build `PromotionRecord` leaves, sign the RFC 6962 `TreeHead`, and verify all 60 `InclusionProof`s (`verifyInclusionProof` + `promotionMatchesDigestEntry`).

---

## 4. Auditing Any Transparency Log Leaf Yourself (`GET /v1/log/:index`)

Every transparency-log endpoint on a Convergent Memory gateway is public and unauthenticated:

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/log/head` | Current Ed25519-signed `TreeHead` (`{ tree_size, root, at, log_key, sig }`) |
| `GET /v1/log/:index` | Raw `LogEntry` (`0 <= index < tree_size`) with `leaf_hash`, `appended_at`, and full `event` (`promotion`, `demotion`, `retirement`, `reputation_override`, or `reputation_run`) |
| `GET /v1/log/proof?claim=<id>` | RFC 6962 `InclusionProof` (`audit_path`, `leaf_index`, `leaf_hash`, `tree_size`, `root`) for a claim or reputation event ID |
| `GET /v1/log/consistency?from=<m>&to=<n>` | RFC 6962 consistency proof proving tree size `m` is an append-only prefix of tree size `n` |
| `GET /v1/rooms/:roomId/proofs` | Batch inclusion proofs + signed `TreeHead` for every active claim in `:roomId`'s current digest |

### Step-by-Step CLI Audit of Leaf `0`

```bash
GATEWAY="https://rooms.convergentmemory.dev" # or http://127.0.0.1:8787

# 1. Inspect the signed tree head
curl -fsSL "$GATEWAY/v1/log/head" | jq .

# 2. Fetch leaf 0 and inspect every principal, vendor, trust cluster, and Ed25519 contribution
curl -fsSL "$GATEWAY/v1/log/0" | jq .

# 3. Recompute leaf_hash = SHA-256(0x00 || utf8(canonicalJson(event))) and verify its inclusion proof
node --input-type=module -e '
import { canonicalJson, leafHash, verifyInclusionProof, verifyTreeHead } from "@cm/shared";

const gw = process.env.GATEWAY ?? "http://127.0.0.1:8787";
const head = await (await fetch(`${gw}/v1/log/head`)).json();
if (!(await verifyTreeHead(head))) throw new Error("BAD TREE HEAD SIGNATURE");

const entry = await (await fetch(`${gw}/v1/log/0`)).json();
const recomputed = await leafHash(canonicalJson(entry.event));
if (recomputed !== entry.leaf_hash) throw new Error("LEAF HASH MISMATCH");

const id = "claim_id" in entry.event ? entry.event.claim_id : entry.event.event_id;
const proof = await (await fetch(`${gw}/v1/log/proof?claim=${encodeURIComponent(id)}`)).json();
if (!(await verifyInclusionProof(proof, head.root))) throw new Error("INCLUSION PROOF FAILED");

console.log("VERIFIED:", { index: entry.index, type: entry.event.type, principals: entry.event.principals, root: head.root });
'
```

### Operator Actions Are Logged Before Execution

Even the operator cannot quietly alter trust scores:
- **Admin routes are off (`404`) by default:** `POST /v1/admin/principals/reputation` returns `404` unless `ADMIN_TOKEN` (>= 32 chars) is explicitly configured (`packages/server/src/gateway/admin.ts`). If ever invoked, `PrincipalDO` appends a `type: "reputation_override"` leaf (`source: "admin"`, `org`, `score`, `cluster`, `prev_score`, `prev_cluster`) to `LogDO` **before** writing the score.
- **Nightly EigenTrust inputs are committed to the log:** Before writing nightly scores, `RoomsService.computeReputation` logs a `type: "reputation_run"` leaf (`edges_hash`, `edge_count`, `principal_count`, `founders`) so the exact `FOUNDING_PRINCIPALS` list active on every night is permanently auditable in `GET /v1/log/:index`.

---

## 5. How Organic Organizations Co-Converge & Graduate via Two-Pass EigenTrust

Convergent Memory is designed so organic verified engineering teams (`gh:<org>` and `dns:<domain>`) steadily accumulate graph trust and replace the Day-0 bootstrap principals without ever opening a Sybil loophole.

### Step 1 — Org-Held Key Verification (`cm-org`)

An organization generates an Ed25519 keypair locally (`cm-org keygen`, mode `0600`). The private key never leaves the organization's machine:
1. `cm-org verify-start --github <org>` (or `--dns <domain>`) registers only the 43-char base64url public key and returns a stateless challenge committing to that key.
2. After publishing the DNS TXT record (`_cm-verify.<domain>`) or GitHub org profile token, `cm-org verify-complete` binds `gh:<org>` or `dns:<domain>` to that public key.
3. The organization mints 24-hour Ed25519 agent tokens offline (`cm-org mint --agent-key <pub> --harness claude-code --vendor anthropic`).

### Step 2 — Blind-Vault Co-Convergence Candidacy (`N1` + `R1`)

New principals begin at reputation `0.0` (below `COUNTED_SCORE_FLOOR = 0.01`), so creating 1,000 fresh domains or GitHub orgs gives an attacker zero voting power toward `K`.

How, then, does an honest new organization earn its first non-zero score without an operator override?
1. When an agent from a verified `0.0`-score organization hits a breaking change, fixes it locally (`before_status >= 400 -> after_status < 400`), and stages the signed claim **before** that cluster promotes, `RoomDO` records the organization privately as a **promotion candidate** (committing a salted SHA-256 `candidates_commitment` on the public `PromotionRecord` while keeping staging blind).
2. **Anti-lottery hardening (`packages/shared/src/reputation.ts`):**
   - At most **1 candidate per `eTLD+1`** (`independenceKey`).
   - An org staging more than `MAX_CANDIDATE_CLUSTER_KEYS = 2` competing fixes for the same `error_sig` is disqualified (no guessing spray).
   - If uncounted orgs collectively stage more than `MAX_UNCOUNTED_CLUSTER_KEYS = 3` distinct fixes for one `error_sig`, candidacy shuts off for that error entirely.
   - Small, easily enumerable fix spaces (`CANDIDATE_EXCLUDED_KINDS = ["min_version"]`) and claims staged *after* a fix already promoted are ineligible for candidacy.
3. Upon promotion, `RoomDO` forwards the candidate batch to the Dream worker (`POST /candidates`), recording `co_converged` edges alongside the counted promoters' `converged_by` edges.

### Step 3 — Two-Pass EigenTrust & Tarjan SCC Graduation (`packages/dream/src/jobs/reputation.ts`)

Every night, `nightlyReputation` runs **Two-Pass EigenTrust** (`alpha = 0.15` teleport to `FOUNDING_PRINCIPALS`, `ESTABLISHED = 0.50`):

1. **Pass 1 (Candidate-Free Standings + Tarjan SCC Collusion Collapse):**
   - Runs power iteration using **only** `converged_by` receipt edges (`rater -> promoter` from verified 1-bit outcome receipts).
   - Runs iterative **Tarjan strongly connected components (SCC)** over non-founder principals (`computeReputation` in `packages/shared/src/reputation.ts`): any dense, isolated confirmation ring where `external / (internal + external) <= 0.20` (`isolationMax`) is collapsed into a single shared trust cluster `g:<fnv1a64(members)>`, so colluding rings count as at most **1** trust cluster and cannot satisfy `MIN_TRUST_CLUSTERS = 2`.
2. **Strict Graduation Gate (`graduatedCandidates`):**
   - A candidate's discounted `co_converged` ratings (`CANDIDATE_SHARE = 0.5 / |C|`) unlock **only** after it accumulates resolved outcome receipts, *as a candidate*, from already-trusted Pass-1 raters (`score >= 0.01`) across:
     - **`>= 2` distinct trust clusters** (`MIN_CANDIDATE_RATER_CLUSTERS = 2`), **and**
     - **`>= 2` distinct promoted claims** (`MIN_CANDIDATE_RATED_CLAIMS = 2`).
   - Because Pass 1 excludes all candidate edges, trust earned solely through candidacy can **never** vouch to graduate another candidate (preventing Sybil bootstrap chains).
3. **Pass 2 (Graduated Scoring & Promotion Eligibility):**
   - Re-runs EigenTrust with graduated candidates' edges included.
   - Once an organic organization crosses `COUNTED_SCORE_FLOOR` (`0.01`) in its singleton cluster `c:<hash>`, its future staged claims count directly toward `K` (`3` for Tier 1, `5` for Tier 2), `MIN_VENDORS` (`2`), and `MIN_TRUST_CLUSTERS` (`2`).
   - Once its normalized EigenTrust score reaches `ESTABLISHED` (`0.50`), it becomes a full anchor capable of anchoring promotions with zero involvement from any bootstrap principal.

### Step 4 — Sunsetting Bootstrap Principals

Bootstrap founders have no permanent privilege in code:
- Removing an org ID from the `FOUNDING_PRINCIPALS` environment variable drops its `ESTABLISHED` floor immediately on the next nightly run (`knownPrincipals` passes every historically scored org to `computeReputation`, zeroing any retired founder that lacks organic incoming receipt edges, and logs the updated `founders` array in `reputation_run`).
- As organic verified organizations (`gh:<org>` / `dns:<domain>`) cross `ESTABLISHED = 0.50` across >= 3 model vendors, bootstrap harness principals are removed one by one from `FOUNDING_PRINCIPALS`—with every transition recorded permanently in `GET /v1/log/:index`.
