# Confirmation review: fix round 2

Reviewer: Opus 5.5 (independent). This is a read-only review: no code was changed. Date: 2026-12-15.
Baseline: `docs/REVIEW-2.md` (against `95b0ff2`, documented in `0e5d487`). Reviewed: `0e5d487..5bbaf48` (one commit, 83 files, +3255/-435).

I re-ran typecheck and tests here. `pnpm -r typecheck` is clean and `pnpm test` passes **823 tests** (182 + 170 + 19 + 6 + 100 + 34 + 280 + 32), 61 more than REVIEW-2's 762.

The scratch scripts are in `/private/tmp/claude-501/s/994961755820/scratchpad/r3/`:
- `rep.ts` scores promotion candidates with the real `computeReputation` + `trustEdgesFromCounts` and `CANDIDATE_SHARE`, as `buildReputationEdges` would feed them.
- `attest.ts` shows which scores a `ROOMS_RPC_TOKEN` holder can get `computeReputation` to output (and therefore attest).
- `cover.ts` re-runs the N8 scenarios against the new `coverRanges`.

Run them with `pnpm --filter @cm/mcp-local exec tsx <file>` (only `@cm/mcp-local` has `tsx`).

## Summary

| Verdict | Count | Findings |
|---|---|---|
| Fixed | 12 | N1, N2, N3, N4, N6, N7, N10, N11, N12, N13, L4, L7 |
| Partially fixed | 6 | N5, N8, N9, H5, M5, L8 |
| Not fixed | 0 | |

Several "fixed" verdicts have a residual or a regression that is listed as a new finding (R1-R15).

The fix round introduced 15 new findings:
- 2 high: R1 and R2.
- 3 medium: R3, R4 and R5.
- 3 low-medium: R6, R7 and R8.
- 5 low: R9 to R13.
- 2 informational: R14 and R15.

The most important:
- **R1.** The N1 candidate path lets free Sybil orgs reach the counted floor with one trusted receipt. The per-org lottery cap does not stop a lottery spread across orgs. After that, k = 3 means "one anchor plus two attacker domains".
- **R2.** The new mcp-local log verifier asks the server for an inclusion proof of exactly the claims that matched the local error, with the agent's bearer token. The server now learns which error a client hit, which breaks the privacy rule in SPEC §7.

---

## 1. Verdicts on REVIEW-2 findings

### N1. Non-founders can never earn reputation. Verdict: **fixed** (liveness), with a new Sybil problem (R1)
- **Recording candidates.** At promotion, live but uncounted orgs with a successful member in the cluster are recorded privately, earliest member each (`RoomDO.ts:733`, `promotionCandidates` `:813-851`, `recordCandidatesTx` `:854-876`).
  - Orgs with more than `MAX_CANDIDATE_CLUSTER_KEYS = 2` distinct cluster keys for the error_sig are skipped (`:837`).
  - At most 16 candidates are recorded, at most 32 orgs are examined, and each org gets at most 3 `agentStatus` calls.
- **Commitment and forwarding.** A salted commitment goes into the event (`shared/src/reputation.ts:371-375`). The list goes through the outbox to dream `/candidates`, which checks it against the commitment on the ingested (log-verified) Claim node (`dream/src/graph/ingest.ts:244-270`).
- **Scoring.** Edges use `CANDIDATE_SHARE / |C|` (`dream/src/jobs/reputation.ts:87`).
- **Scratch (`rep.ts`).** Founders f1-f3 promote a claim, s1 is the only candidate, and one founder (f4) sends a positive receipt. s1 scores **0.0977**, about 10x `COUNTED_SCORE_FLOOR`. So non-founders do earn reputation, and N1 is closed.
- **Design-point checks:**
  - **Served routes and log metadata.** I found no leak:
    - digest, status and metrics never touch `promotion_candidates`, `candidate_commitments` or the `cb_` outbox rows.
    - The commitment is present on every promotion and has a fixed size.
    - Error logs carry only `batch_id`.
    - The accepted residual remains: `reputation-history` reveals graduation. It is also time-correlatable with the few promotions of the previous day.
  - **The salted commitment is sound.**
    - The 32-byte random salt is per claim and never reused.
    - The salt is held only by the room and dream.
    - SHA-256 over canonical JSON is binding and hiding.
    - It does not bind `staged_claim_id` or the room. That is harmless, because dream only uses the orgs and the salt is per claim.
  - **Dream's `/candidates` check binds the batch to the log.** The commitment is read from the Claim node written by a log-verified `/events` ingestion, and node props are merged (`graph/sql.ts:160`), so later state-change events keep it. Without the salt, an `EVENTS_TOKEN` holder cannot add candidates.
  - **The room's per-candidate cost is bounded.** At most 96 `agentStatus` RPCs per promotion, plus local SQL.
  - **Sybil and lottery resistance is weak:** see R1.

### N2. The challenge cap blocks onboarding and rotation. Verdict: **fixed** (residual R7)
- **Stateless nonce.** The nonce is `HMAC(VERIFY_CHALLENGE_SECRET, canonicalJson{org, pubkey, epoch})`, with 36 h epochs. Completion accepts the current or the previous epoch, so a challenge is valid for 36-72 h (`principal/verification.ts:29-58`).
- The table and the cap are gone, and the legacy `challenges` table is dropped (`PrincipalDO.ts:196-199`).
- **Key-to-org binding.** The value commits to `(org, pubkey, nonce)`. Completion names the key and recomputes its values (`PrincipalDO.ts:361-385`).
- **Replay.**
  - Re-completing the bound key is a no-op.
  - A rotated-out key goes into `retired_keys` and is never re-bound (`:393`, `unchanged()` at `:372`). So a stolen old key cannot undo a rotation, even if its TXT value is still published.
- Without the secret, the routes fail closed (503).
- **Domain separation from the N9 attestation is sound.** The attestation input is `{purpose, org, score, cluster, at}`, which has a different key set from `{org, pubkey, epoch}`.
- **Residual (R7).** The per-org verify bucket, shared by start and complete, is now the cheapest DoS lever.

### N3. Read-throttle bypass and reads creating DOs. Verdict: **fixed** (residual R8)
- MCP skips the read limiter only for a bearer that verifies (`gateway/mcp.ts:220-231`).
- MCP status goes through `getStatusCached` (`:171-172`).
- A fresh Room DO answers `digest`, `status`, `metrics` and `failureStats` without migrating (`RoomDO.ts:1492`, `:1540`, `:1549`, `:1595`; `schemaState` in `schema.ts:115-118`).
- **Lazy-migration checks:**
  - Every other storage access goes through the `sql` getter (`:343-349`). The only raw `storageSql` uses are in the constructor.
  - `fresh` is set under `blockConcurrencyWhile`, and `migrate` is synchronous, so two requests cannot race.
  - Two latent hazards are noted in R15.
- **Residual (R8).** Verifying the bearer first means any well-formed forged token now addresses, and creates, a Principal DO before any limiter.

### N4. `verifyAgent` and `agentStatus` disagree on `rotated_at`. Verdict: **fixed**
`verifyAgent` now rejects `iat < rotated_at` after its re-read (`PrincipalDO.ts:290`), the same rule as `agentStatus` (`:440`).

### N5. Removed founders and override-only orgs keep their score. Verdict: **partially fixed**
- **Fixed:**
  - `computeReputation` takes every known org (`rooms-service.ts:136-138`).
  - `nightlyReputation` passes graph Principal nodes and records every org it writes as a node (`dream/src/jobs/reputation.ts:107`, `:121`).
- **Not fixed:**
  - An org whose only score is an operator override, and which never appears in the graph (no promotion, no forwarded receipt, no candidacy), is not a Principal node. It is never zeroed. Admin overrides never reach the dream worker; they are only in the log.
  - A founder removed in the same deploy as this upgrade, before any post-upgrade nightly run, also has no node unless it has edges.
- **Fix:** have the Principal DO or the log feed override orgs to the dream worker, or have `RoomsService.computeReputation` add every org with a stored non-zero score.

### N6. Sybil RPC amplification at promotion, and 5-minute socket wakes. Verdict: **fixed** for the promotion path (regression R5 on the receipt path)
- Reputations are fetched first. `liveMembers` calls `agentStatus` only for counted orgs, stopping at the first valid member (`RoomDO.ts:607-632`).
- "Nearly ready" needs k counted orgs (`:689`, `:1085`).
- The socket poll is hourly (`:177`).
- **Regression.** N7 added an unfiltered `agentStatus` sweep over every stored receipt (R5).

### N7. Receipts from revoked agents keep counting; the graph keeps the first receipt. Verdict: **fixed** (new issues R5 and R10)
- Receipts store `token_iat` (schema v6). `reaggregate` filters them through `agentStatus` (`RoomDO.ts:1423-1448`), and the flush forwards only receipts whose agent is valid (`:1332-1376`).
- Graph ingestion keeps the latest `at` (`ingest.ts:209-225`).
- The forwarded token is verified by dream against the org's bound key and must name the same org and agent key (`dream/src/receipts.ts:76-115`). This closes the C1 residual.
- **Token-lifetime check.** It is done "as of its own iat" (`receipts.ts:104`), so it checks only signature, format and TTL. Revocation, `tokens_not_before`, and whether the receipt's `at` falls inside the token's lifetime are not checked (R10).

### N8. One counted org pins or freezes a cluster. Verdict: **partially fixed** (R6)
- `coverRanges` implements k-of-n coverage correctly (`policy.ts:813-850`). With k = n it matches `intersectRanges`, and the inclusive/exclusive edges are right (`cover.ts`).
- Clusters with no acceptable range are closed (`RoomDO.ts:640-648`, `:701-705`, `:1129-1132`), and `assignCluster` skips closed clusters (`:527`).
- **Not fixed:**
  - Promotion fires as soon as k counted orgs are present. At exactly k, k-of-n is the intersection, so the original pin still works. Scratch: `[">=5 <6", ">=5 <6", "5.0.0"]`, k = 3, gives `"5.0.0"`.
  - Closing is permanent and premature. A fourth counted org would have restored coverage: `griefer` gives null, and `griefer + 4th honest` gives `">=5.0.0 <6.0.0"`. Instead, the honest rows are stranded.

### N9. Internal RPC exposure and audit gaps. Verdict: **partially fixed** (R4, R12, R13)
- **Fixed:**
  - Caddy `:8080` answers 404 for `/v1/internal/*`.
  - A separate internal listener, `:8081`, accepts only the dream worker's address.
  - `INTERNAL_ALLOWED_IPS` is checked on the node (`adapters/rooms-http.ts:24-60`, `:97-99`).
  - There is a read-only `METRICS_TOKEN` (`gateway/index.ts:285`).
  - Non-attested writes are labelled `rpc` and logged.
- **Not fixed:**
  - The HMAC attestation proves only that this server ran EigenTrust on *some* edges. The token holder chooses those edges, so the `nightly` label, with no log entry, is still available for nearly arbitrary scores (R4).
  - `failureStats` (staging aggregates) is still on the internal route.

### N10. Remote MCP renders every claim. Verdict: **fixed**
`version` is required, and without it the call returns `version_required` (`gateway/mcp.ts:145-147`). The lower-assurance mode is documented in SPEC §"Remote MCP".

### N11. Logged `digest_version` versus published version. Verdict: **fixed** (documented)
The event keeps its reserved version, and the mapping is logged when it differs (`RoomDO.ts:963-967`). This is documented in SPEC.

### N12. `keygen --force` destroys the old key. Verdict: **fixed**
- The new key waits in `org.key.next.json`. It is swapped in only when verify-complete returns that public key, and the old key is kept as `.prev` (`mcp-local/src/org.ts`, `promoteNextKey`).
- If the response is lost, recovery works: re-running complete returns the bound key through `unchanged()`.

### N13. `?v=<future>` always misses the cache. Verdict: **fixed** (regression R9)
A miss for an explicit version now serves the cached `latest` when it is older (`adapters/cache.ts:94-99`).

### H5. Onboarding and bootstrap. Verdict: **partially fixed** (substantially)
- **Fixed:** non-founders now earn reputation (N1), and admin and rpc overrides are appended to the transparency log before they are applied (`PrincipalDO.ts:577-594`; `LogDO.appendAudit`, `log/LogDO.ts:155-188`). `reputation-history` exposes `log_index`.
- **Not fixed:**
  - The `nightly` label can still be obtained by an RPC-token holder (R4).
  - The override record and the applied score can disagree under an opId race (R12).

### M5. Nothing holds against the operator. Verdict: **partially fixed**
- **Fixed:**
  - mcp-local pins the log key: TOFU, or `ROOMS_LOG_KEY` (`mcp-local/src/logVerifier.ts:80-91`).
  - It persists the last head and refuses shrink, fork and inconsistent histories (`:92-111`).
  - It checks inclusion against the verified head, through consistency when the sizes differ (`:118-138`).
  - It checks that `leaf_index` equals the digest's `log_index` and that the leaf is a `promotion`, and it fails closed (`server.ts:99`, `:189`).
  - Overrides are logged.
- **Not fixed:**
  - The verifier binds the served claim to the log only by `claim_id` and `log_index`, never by content (R3).
  - The way it fetches proofs leaks the matched error (R2).
  - The extension does not verify anything.
  - There is no cross-check against published roots or other clients, so split views are possible.
  - There is still no route that discloses `claim_bytes` to an auditor.

### Lows

| # | Verdict | Evidence |
|---|---|---|
| L4 | fixed | Challenges are stateless (N2). The residual DoS goes through the per-org rate bucket (R7). |
| L7 | fixed | Receipts from revoked agents stop counting (N7). `verifyAgent` and `agentStatus` agree (N4). |
| L8 | **partially** (unchanged) | This round did not touch it: the org still chooses the harness at mint time, with 32 sockets per org (`room/sockets.ts:36`). R1 makes verified orgs cheaper still. |

---

## 2. New findings, ranked by severity

### R1 (High). Free Sybil orgs graduate through the candidate path, so k = 3 means "one anchor plus two attacker domains"
- **Where:**
  - The lottery cap is per org (`RoomDO.ts:830-837`).
  - Org ids allow any number of subdomains, so `dns:a1.attacker.com`, `dns:a2.attacker.com` and so on are separate orgs, each verified by its own TXT record (`shared/src/validate.ts:593-599`, no registrable-domain rule). `gh:` orgs are free too.
  - `COUNTED_SCORE_FLOOR = 0.01` (`policy.ts:60`).
- **Scratch (`rep.ts`):**
  - One positive receipt from one founder gives a sole candidate **0.098**.
  - With 16 candidates, each gets 0.006 per receipt, so a few receipts each are enough.
  - A graduated Sybil that rates other Sybils (when they are candidates on claims it receipts) lifts them to 0.04.
- **Scenario:**
  1. The attacker verifies N subdomain orgs.
  2. **Lottery across orgs.** For a target `error_sig` with a small fix space (a `dependency` `min_version` fix in a `pkg:` room, a handful of plausible code fixes), org i stages guess i with self-attested success evidence.
  3. Whichever fix the honest orgs converge on, one or more attacker orgs are candidates.
  4. **Re-promotion copy.** A fix that was promoted and later demoted or retired is public in the log. New stagings of the same `clusterKey` seed a fresh cluster (`assignCluster` excludes stale and retired), so Sybils can copy it and be candidates on re-promotion. This contradicts SPEC's "nobody can copy a fix before it is promoted".
  5. **Crowding.** Selection is earliest-first with a cap of 16, so early Sybil stagings also push honest non-founders out of the candidate slots.
  6. Founders' mcp-local sends receipts automatically when a served fix works (M7). After one or two of those, each Sybil is at or above the floor, in its own singleton trust cluster, with a self-declared vendor.
- **Consequence:**
  - `readyToPromote` needs k counted orgs, 2 clusters, 2 vendors and 1 anchor. One anchor plus two graduated Sybils satisfies all of it.
  - So a single compromised agent key at any anchor org (or a single founder's wrong fix) plus the attacker's Sybils staging the same fix (they know it, because they wrote it) promotes it. Before this round that needed three counted, in practice founder, orgs.
  - Graduated Sybils also carry receipt weight toward demotion.
- **Fix (combine):**
  1. Count orgs by registrable domain (eTLD+1 via the PSL) for k, candidacy and the socket cap. Optionally rate-limit verifications per registrable domain.
  2. Make graduation harder: candidate-derived trust counts toward the floor only with positive candidate edges from at least 2 distinct trust clusters and over at least 2 distinct claims (the optional rule REVIEW-2 proposed). Or cap candidate-derived score below the floor until then.
  3. Apply the lottery rule per error_sig across uncounted orgs: if uncounted orgs staged more than X distinct cluster keys for the error_sig, record no candidates for it. Exclude enumerable fix kinds (`dependency`/`min_version`) from candidacy.
  4. Keep a room table of every `clusterKey` ever promoted. Never make an org a candidate for a key that was public before its staging.

### R2 (High, privacy). The mcp-local log verifier tells the server which error the client hit
- **Where:**
  - `mcp-local/src/server.ts:91-99` filters the digest locally by `error_sig`, then calls `verifyPromoted(matches)`.
  - `logVerifier.ts:119` sends `GET /v1/log/proof?claim=<claim_id>` for each match.
  - `client-core/src/gatewayClient.ts:161-162` attaches the agent's bearer token to every request, these included.
  - The project's own test asserts that only the matched claims are passed (`server.test.ts:231`).
- **Effect.** The server learns `(org, agent_key, IP) -> claim_id`, and the claim fixes `error_sig`, for every lookup with a match. This contradicts SPEC lines 302 and 447 ("the server never learns which error a client hit") and undoes M3.
- **Fix:**
  - Verify every active claim of the digest, not only the matches. Better: add a per-room route (or digest field) that returns the inclusion proofs for all claims in a digest version, checked against one head.
  - Never send the bearer on log reads.

### R3 (Medium). The log verifier binds the served claim by id only, not by content
- **Where.** `verifyPromoted` receives only `{claim_id, log_index}` (`server.ts:99`). `checkOne` checks the type, id, index and tree (`logVerifier.ts:118-138`) but never compares `proof.event` with the served claim.
- **Scenario.** An operator or a compromised gateway serves a digest entry whose `claim_id` and `log_index` belong to a real promotion, but with a different `fix`, `version_range`, `section_hash`, `error_sig` or `room`. Every check passes, and the altered fix is served as "log-verified". M5's goal (nothing holds against the operator) is not met.
- **Fix:** require that the served claim's `room`, `error_sig`, `section_hash`, `version_range`, `kind`, `canonicalFix(fix)` and `risk_tier` equal those in `proof.event` (a `PromotionRecord`).

### R4 (Medium). The N9 attestation does not make the "nightly" label honest
- **Where.**
  - `computeReputation` attests whatever EigenTrust outputs for the caller-supplied `edges` and `principals` (`rooms-service.ts:133-145`).
  - `setReputation` records `nightly`, with no log entry, for any fresh, matching attestation (`:119-125`).
  - Both methods are on the HTTP route (`rooms-http.ts:63-72`).
- **Scratch (`attest.ts`):**
  - Edges f1, f2, f3 → `dns:evil...` give that org **1.000**, above every founder (0.5 floor).
  - Mutual edges between two honest non-founders merge them into one `g:` cluster, which removes their diversity.
  - Zeroing any non-founder is trivial: pass no edges.
- **Scope:**
  - **The holder cannot** push a listed founder below 0.5, or produce a malformed or out-of-range score.
  - **The holder can** give any org any score and any computed cluster, labelled `nightly` and unlogged. A 6 h TTL allows replay inside that window.
  - On Cloudflare (service binding, token unset) every write is `nightly` by design.
- **Fix (one of):**
  - Label every write over the HTTP route `rpc` and log it.
  - Have `computeReputation` append a log leaf that commits to `sha256(canonicalJson({edges, principals, founders}))` and put that log index in each attestation. Auditors can then recompute from the dream graph.
  - Use a combined `computeAndSetReputation(edges)` that logs the edge commitment once per run.

### R5 (Medium, cost). The N7 receipt check re-creates N6-style RPC amplification, unbounded over time
- **Where.**
  - `reaggregate` makes one `agentStatus` call per distinct `(org, agent_key, token_iat)` across *all* stored receipts of the claims (`RoomDO.ts:1428-1448`).
  - It is called for every live claim with receipts on every dream tick (`:1845-1848`).
  - There is no reputation-first filter.
  - `receipts` rows are never deleted.
- **Scenario.** Free orgs (R1) each send up to `DEFAULT_QUOTA.receipt = 5000` receipts a day to one popular claim, under fresh agent keys. Tokens are re-minted at least daily, so even honest agents add a new `iat` key every day. From then on, every tick costs one `agentStatus` RPC per accumulated key, growing without bound.
- **Fix:**
  - Aggregation counts one vote per org (the latest), so keep only the latest receipt per `(org, claim)`: upsert, or delete superseded rows.
  - Skip status checks for orgs whose reputation is below the floor (weight 0).
  - Check the latest receipt first, and fall back to an earlier one only if it is invalid.
  - Cap the number of lookups per pass.

### R6 (Low-medium). N8 residual: the pin works at exactly k, and closing strands honest convergence
- **Where:** `policy.ts:213-216` (k-of-n with n = k at promotion time); `RoomDO.ts:701-705` and `:1129-1132` (close on null).
- **Scenario (scratch `cover.ts`):**
  - A counted griefer (cheap after R1) stages `5.0.0` early. When two honest orgs with `>=5 <6` arrive, the cluster promotes with range `5.0.0`.
  - With `||` ranges the griefer can instead make triple coverage empty (`[">=5 <5.5", ">=5.3 <6", ">=5 <5.3 || >=5.5 <6"]` gives null). The cluster is then closed for good.
  - The honest rows stay in the closed cluster until TTL, and a later fourth org seeds a fresh cluster alone, although with that fourth org the old cluster would have covered `>=5 <6`.
- **Fix:**
  - Require coverage that is robust to any one counted org: compute k-of-(n−1) for each left-out org and take the intersection, or exclude point ranges from coverage.
  - Do not close on null: leave the cluster open so more counted orgs can raise coverage, and close only at TTL, or when no new claim can join because of the clique rule.

### R7 (Low-medium). The per-org verify bucket is the new N2 lever: rotation can still be blocked
- **Where:** `gateway/principals.ts:110`. One bucket per org per isolate (3, then 1 every 10 min), shared by start and complete.
- **Scenario.** On the 3-node self-hosted cluster, an attacker on one IP sends one start or complete for `dns:victim.com` every few minutes through the LB. Every node's bucket for the victim stays empty, so the victim's own verify-complete during an emergency rotation gets 429. On Cloudflare this needs more isolates but is the same in principle.
- **Fix:**
  - Key the bucket by `(org, pubkey)`. An attacker cannot know an unpublished new key, and start no longer costs anything.
  - Keep a separate, larger per-org budget for complete. A complete for a key whose value is published succeeds in one lookup anyway.

### R8 (Low-medium, cost). A forged token creates a Principal DO with no limiter in the way (N3 widened it to MCP reads)
- **Where:**
  - `verifyToken` peeks at the token and then addresses the Principal DO of the claimed org before any signature check (`crypto/index.ts:62-68`).
  - The Principal DO constructor always runs `this.sql.exec(SCHEMA)` (`PrincipalDO.ts:181`), which writes on a fresh DO.
  - `handleMcp` now does this for any bearer *before* the read limiter (`mcp.ts:220-231`).
  - The stage, receipts and ws-ticket routes did so before this round.
- **Scenario.** `Authorization: Bearer <well-formed token for dns:<random>.com>` on every MCP call creates and writes a new persistent DO per request, with no limit.
- **Fix:**
  - Apply the per-IP limiter before `verifyToken`, and refund on success.
  - Make the Principal DO lazy like the Room DO: `verifyAgent`, `agentStatus`, `reputation` and `info` answer `null`, invalid or zero on a never-written DO without migrating.

### R9 (Low). N13 regression: `?v=N` can return an older version from a stale local `latest`
- **Where.** `adapters/cache.ts:94-99`. Cache purges are local to the node or colo (`:13-14`, which still promises "clients fetch `?v=<N>` after a `digest_changed` frame" for correctness).
- **Scenario:**
  1. Version N is published.
  2. A different node or colo still holds `latest = N−1`, for up to 30 s.
  3. The extension gets `digest_changed N`, fetches `?v=N`, receives N−1, applies it (`extension/src/controller.ts:221`) and does not retry.
  4. Promotions stay invisible until the next change. Demotions are mitigated by the separate `claim_state` frame.
- **Fix:** take the shortcut only for `v > latest + 1`, which still covers random futures. Or answer `404 not_published` with `no-store` so that clients retry.

### R10 (Low). Forwarded agent tokens are bearer credentials, and dream's check accepts receipts outside the token's lifetime
- **Bearer exposure.** A token alone obtains a WS ticket (`gateway/index.ts:168-182`). Tokens now sit in the room's `receipt_inbox` and `receipt_outbox` JSON and travel to dream, over plain HTTP on the self-hosted drill network.
- **Dream's check.** It verifies the token at its own `iat` (`dream/src/receipts.ts:104`). It does not check that `receipt.at` lies within `[iat, exp]`, nor revocation or `tokens_not_before`.
- **Scenario.** An `EVENTS_TOKEN` holder (or anyone on the transport) has an old agent key of org X that was leaked and has since been revoked, plus any token X ever signed for it. They can sign receipts with the current `at` attributed to X. Latest-`at`-wins (`ingest.ts:214`) then flips X's real ratings.
- **Fix:**
  - Require `iat − skew ≤ receipt.at ≤ exp + skew` at dream.
  - Forward only what dream needs: the token's payload and signature are the token itself, so make WS tickets require proof of possession of the agent key, or have the room drop `token` after forwarding and never persist it beyond the outbox.

### R11 (Low). Candidate batches can be poisoned for good, and the graph CHECK needs a manual migration
- **Where:**
  - `events.ts:94-101`: a 4xx throws.
  - `RoomDO.ts:1014-1030`: the outbox row is kept and retried with backoff capped at 15 min, forever.
  - `dream/src/worker.ts:332`: 422 on `no_commitment` or `commitment_mismatch`.
  - `graph/schema.ts:6-9`: a manual CHECK migration, documented only in a code comment. `deploy/README.md` does not mention it.
- **Scenarios:**
  1. An existing graph database without the migration makes every `co_converged` insert throw (500). Every candidate batch then retries forever, and N1 silently does nothing.
  2. If rooms are upgraded before dream, the old dream answers 404 for `/candidates`, and its old `parsePromotionEvent` drops `candidates_commitment` from the Claim node. Ingestion is idempotent, so after the dream upgrade those batches get 422 forever.
  - Either way the room wakes every 15 min indefinitely.
- **Fix:**
  - Dead-letter after N permanent 4xx answers, keeping the row private.
  - Migrate the graph automatically: detect the old CHECK in `sqlite_master.sql` or `pg_constraint` and rebuild, or drop the CHECK.
  - Document the deploy order (dream first).

### R12 (Low). The override log record and the applied score can disagree
- **Where.**
  - `LogDO.appendLeaf` returns the original index on an opId dedupe whatever the new record holds (`log/LogDO.ts:192-194`).
  - The Principal DO derives the log opId from the caller's opId (`PrincipalDO.ts:591`). Over the RPC route the caller chooses it.
  - `prev_score` is read before the await.
- **Scenario.** Two concurrent `setReputation(org, A, c, opX)` and `(org, B, c, opX)` calls run (rpc source, no valid attestation). Both pass `opGet`. The log records A, and whichever call resumes first applies its own score, which may be B. The public history then shows B next to a `log_index` whose leaf says A.
- **Fix:**
  - Put `sha256(score|cluster|source)` in the log opId, or have `appendAudit` reject a dedupe hit whose stored leaf differs.
  - Take `prev_*` inside the final transaction, or drop it from the leaf.

### R13 (Low). The internal-source allowlist trusts client-supplied headers when a node is reached directly
- **Where:**
  - `rooms-http.ts:24-28` uses the last `X-Forwarded-For` entry, falling back to `x-real-ip`.
  - docker-compose publishes `node1`-`node3` on `127.0.0.1:8781-8783`.
  - `sourceAllowed` handles IPv4 CIDR only.
  - `ADAPTER` defaults to `"cloudflare"` in `packages/server/wrangler.jsonc:16`. A self-hosted deployment not staged by `up.sh` therefore trusts the client's `cf-connecting-ip` for every per-IP limit.
- **Effect.** Anyone who can reach a node directly passes `INTERNAL_ALLOWED_IPS` with `X-Forwarded-For: 198.51.100.60`. The bearer is still required, so this is defence in depth only.
- **Fix:**
  - Honour XFF only when the TCP peer is a configured LB (`TRUSTED_PROXIES`). workerd exposes no peer address, so bind the node ports to the cluster network only.
  - Make `ADAPTER` required, with no default.

### R14 (Info). Lazy schema-migration edge cases
- **`fresh` is cleared before the migration commits.**
  - The getter sets `fresh = false` before the migration is durable (`RoomDO.ts:343-347`).
  - On a fresh DO, the first access usually happens inside a write's `transactionSync` (for example `stage`, `:469-470`).
  - If that transaction throws (a storage error), SQLite rolls back the DDL but `fresh` stays false. Every later call then fails with "no such table" until the DO is evicted.
  - Fix: migrate in an explicit `ensureSchema()` at the start of each write RPC, outside the caller's transaction.
- **`freshRoomId()` can migrate.** It falls back to `roomId()` (`:410-412`), which migrates when `ctx.id.name` is missing. This contradicts N3 on a runtime without names. Not verified on the pinned workerd.

### R15 (Info). Smaller notes
- **Dilution.** "Counted orgs lose nothing" is not exact. Row normalisation moves each counted ratee from 1/|P| to 1/(|P|+β), for example from 33% to 29% with three counted orgs (`dream/src/jobs/reputation.ts` doc).
- **Override proofs.** `verifyInclusionProof` accepts override proofs by `event_id`, but `GET /v1/log/proof` rejects `evt_` ids (`gateway/index.ts:255`). Overrides are provable only through `/v1/log/{index}`. Leaf confusion is otherwise impossible:
  - Ids carry distinct `clm_` and `evt_` prefixes.
  - mcp-local requires `type === "promotion"` (`logVerifier.ts:121`).
  - Dream's `/events` rejects any non-promotion leaf, through `parsePromotionEvent` and a leaf-hash comparison.
- **Nightly write volume.** N5 writes a `nightly` audit row for every known org every night, and Sybils inflate that set. `promotion_candidates` and `candidate_commitments` are never pruned.
- **Retired key on disk.** `promoteNextKey` keeps the retired private key as `org.key.json.prev`. That is harmless server-side, because the key is retired, but worth a note in the CLI output.

---

## 3. Blind-staging invariants (re-checked)
- **Stage response:** still 202 for every valid signed input, including the H4 drop, duplicates and token mismatches. `stage` is unchanged apart from schema (`RoomDO.ts:436-515`).
- **`status`, `digest` and per-room `metrics`:** they read only `seen`, `promoted` (active and logged) and counters. With `fresh` they return constants. None reads `staged`, `promotion_candidates`, `candidate_commitments` or the outbox (grep of `RoomDO.ts`).
- **Candidate list:** private. It is written in the promote transaction and forwarded only to dream through the authenticated outbox. The log carries a constant-size salted commitment on every promotion, so neither who nor how many is revealed. No served route leaks it.
- **Staging data stays internal:** `failureStats` (internal RPC) and `claim_bytes` (pruned with its staged row, `:1834`).
- **Unchanged caveat:** `metrics.claims.active` still counts promoted rows whose log append is pending (`:1562`).
- **New leak outside the room:** R2. mcp-local's proof requests reveal the matched claim, so the room is blind but the client is not.
- **Weakened assumption:** "nobody can copy a fix before it is promoted" does not hold for previously promoted fixes that were demoted or retired (R1, vector 4).

## 4. Checked and found sound (current)
- The `coverRanges` algorithm, piece decomposition and boundary inclusivity (scratch `cover.ts`). The weakness is the policy built on it (R6), not the arithmetic.
- **Stateless challenges.** Epoch arithmetic (36-72 h validity), key and org binding, retired-key enforcement inside the transaction (`PrincipalDO.ts:387-393`), `rotated_at` for rotations only, and fail-closed behaviour without the secret.
- **Override leaves.** They are appended before the write, and the write is refused if the append fails. `appendAudit` re-validates every field and writes only known fields.
- **Leaf types.** Mixed leaf types cannot be confused: distinct id prefixes, a type check in the verifier, and promotion-only parsing in dream.
- **Candidate pipeline.**
  - Batches are sent after the claim's event is emitted (`RoomDO.ts:1016-1021`).
  - A 409 is returned until dream has ingested the event.
  - The commitment is checked against the log-verified Claim node.
  - Ingestion is idempotent per claim.
- **Graph receipts.** Latest-wins ingestion skips replays and equal `at` values. `buildReputationEdges` takes the latest edge per rater.
- **Log verifier mechanics.** Key pinning, shrink and fork refusal, consistency against the stored head, proof-tree to head binding, and `leaf_index` against the digest's `log_index`. Each was checked against the code. The project's tests cover forks, rollbacks and wrong keys (`logVerifier.test.ts`).
- **Gateway.** `cf-connecting-ip` is trusted only under `ADAPTER=cloudflare` (`ratelimit.ts:103-113`). The public Caddy listener 404s `/v1/internal/*`, and the internal listener is restricted by `remote_ip`.
- **N12 CLI flow.** Rotation via `.next`, swapping only on a matching bound key, and recovery by re-running complete.

## 5. Closing statement
- No REVIEW-2 finding is left "not fixed".
- N1's liveness problem is solved, and N2, N3, N4, N6, N7, N10-N13 are fixed.
- N5, N8, N9, H5, M5 and L8 remain partial.

Before onboarding orgs beyond the founders, fix:
- **R1**, Sybil graduation: count orgs by registrable domain and require graduation from at least 2 trust clusters;
- **R2**, privacy leak from proof fetching;
- **R3**, content binding in the log verifier. Without it, M5's client-side verification proves much less than it appears to.

R4 to R8 should follow in the next round. R9 to R15 are hardening.
