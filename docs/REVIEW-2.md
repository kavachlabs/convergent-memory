# Confirmation review: fix round 1

Reviewer: Fable. This is a read-only review: no code was changed. Date: 2026-12-15.
Baseline: `docs/REVIEW.md` against `41583f3`. Reviewed: `41583f3..95b0ff2`, which covers `80bafa0`, `5ef70d0` and `95b0ff2`.

I re-ran typecheck and tests here. `pnpm -r typecheck` is clean and `pnpm test` passes 762 tests (182 + 170 + 19 + 6 + 91 + 22 + 240 + 32).

The scratch scripts are in `/private/tmp/claude-501/s/417780967390/scratchpad/`:
- `r2/agg2.ts` re-runs the original H1, H2 and H3 scenarios against the new `policy.ts`, and adds intersection edge cases.
- `norm.mts` is the original M11 corpus, re-run unchanged.
- `r2/merkle.mts` fuzzes inclusion and consistency proofs.

Run them with `pnpm --filter @cm/mcp-local exec tsx <file>`.

## Summary

| Verdict | Count | Findings |
|---|---|---|
| Fixed | 23 | C1, H1, H2, H3, H4, H6, M1, M2, M3, M6, M7, M8, M9, M10, M11, L1, L2, L3, L5, L6, L9, L10, L11 |
| Partially fixed | 7 | H5, M4, M5, L4, L7, L8, L15 |
| Not fixed | 0 | |
| Intentionally open | 3 | L12, L13, L14 |

The fix round introduced 13 new findings:
- 1 high: N1.
- 2 medium: N2 and N3.
- 4 low-medium: N4 to N7.
- 4 low: N8 to N11.
- 2 informational: N12 and N13.

The most important is **N1**: under the H1 score floor, no organisation outside the founding list can ever earn reputation. So the system cannot grow past its founders without operator overrides.

---

## 1. Verdicts on REVIEW.md findings

### C1. Unauthenticated dream ingestion. Verdict: **fixed** (residual noted)
- **Fail closed.** `/events` and `/receipts` need `EVENTS_TOKEN`, and `/run` needs `RUN_TOKEN`. When the token is unset the route answers 503 (`packages/dream/src/worker.ts:317-319`). The bearer check is constant-time (`:251-264`).
- `packages/dream/wrangler.jsonc` sets `"workers_dev": false`.
- **Events are checked against the log.** Each event is accepted only if its canonical leaf equals the Log DO's leaf at `log_index` (`worker.ts:284-289`). Without a log reader the route refuses everything (`:279`).
- **Receipts come from the room.** The Room DO's outbox sends them (`RoomDO.ts:1142`), and the dream worker re-verifies each agent signature (`dream/src/receipts.ts:57-84`).
- **My original attack no longer works.** A forged promotion event fails the log check, and an unauthenticated `/receipts` call gets 401 or 503.
- **Residual (Low, see N7).** Re-verifying signatures does not stop the only party that can reach `/receipts`: an `EVENTS_TOKEN` holder can generate its own agent key, sign receipts with it, and attribute them to any org. The comment at `receipts.ts:6-7` acknowledges this. To close it, forward the org-signed agent token with each receipt and verify it against the org's public key.

### H1. Zero-reputation orgs counted toward k. Verdict: **fixed**
- Only orgs with a valid reputation of at least `COUNTED_SCORE_FLOOR` (0.01) count toward k, vendors and trust clusters (`room/policy.ts:60-65`, `:149-170`).
- Uncounted orgs have no trust cluster at all.
- **Scratch re-run:** one anchor plus two zero-score Sybils, with the second vendor coming from a Sybil, now gives `ready: false`. Before the fix it was `true`.
- The fix creates a new liveness problem: see **N1**.

### H2. One receipt blocks demotion. Verdict: **fixed**
- A failure is excused only by successes in the *same* `env_hash` from at least 2 orgs, with summed weight of at least 1.0 and outweighing that environment's failures (`policy.ts:364-425`).
- Each org counts once per claim.
- **Scratch re-run:**
  - Five honest failures plus a 0.01-weight success from a made-up environment now give `stale_reverify`. Before the fix the claim stayed `active`.
  - Two orgs at weight 0.6 succeeding in one honest org's environment excuse only that environment's failure, and the claim is still demoted.
  - In a shared environment, five failures at weight 1 against two successes at 0.6 are not excused.
- **Residual (by design).** `env_hash` hashes coarse facts (runtime major, OS family, harness; `mcp-local/src/server.ts:61-66`), so anyone can guess it. The rule is therefore a weighted majority vote per coarse environment. That is acceptable, but it should be documented.

### H3. Stuffing decides the served fields. Verdict: **fixed** (residual: N8)
- The served fields come from one claim per *counted* org (`policy.ts:192-216`).
  - `version_range` is the intersection of those orgs' ranges.
  - `section_hash` must be reported by at least k orgs, or by an anchor.
- A tier-2 sandbox pass is bound to the probed range (`RoomDO.ts:596`, `:628`, `:958-968`).
- **Scratch re-run:** a zero-score org staging four copies of `>=1.0.0` with a bogus `section_hash` no longer affects the result. The served fields are `>=5.0.0 <6.0.0` and the honest section.
- **Intersection edge cases all behave correctly:**
  - `||` ranges: `>=1.5.0 <2.0.0 || >=3.0.0 <3.5.0`.
  - Disjoint ranges: `null`, so the cluster does not promote.
  - `*` with `*`: `*`.
  - A single point: `2.0.0`.
  - Bounds that are inclusive in one range and exclusive in another resolve to the exclusive bound.

### H4. Re-using a promoted `claim_id`. Verdict: **fixed**
- `stage()` drops a `claim_id` that already exists in `promoted`, and the client still gets the same 202 (`RoomDO.ts:411-413`).
- `digest()` checks provenance (`clusters.promoted_claim_id = claim_id`) instead of comparing ids (`:1206-1225`). So a staged row can no longer suppress a served claim or raise `exposed`.

### H5. Onboarding and bootstrap not wired. Verdict: **partially fixed**
- **Fixed:**
  - Verification is public: start and complete (`gateway/principals.ts:113-141`).
  - Orgs mint tokens locally with `cm-org` (`mcp-local/src/org.ts:95-113`).
  - `nightlyReputation` always runs `computeReputation` with the founders (`dream/src/jobs/reputation.ts:69-87`, `rooms-service.ts:74-81`).
  - The room forwards receipts.
  - Operator reputation writes are recorded with `source: "admin"` and served publicly (`PrincipalDO.ts:573-633`).
- **Not fixed:**
  - Manual writes are audited only inside the Principal DO. They do not go into the transparency log, so the operator can rewrite the audit trail itself.
  - The internal route's `setReputation` is always labelled `nightly` (N9).
  - Most importantly, non-founders can never earn reputation (**N1**). The bootstrap therefore still depends on the operator back door for any org outside the founding list.

### H6. `min_version` dependency names any package. Verdict: **fixed**
- `checkFixForRoom` runs at parse time and again at promotion (`shared/src/validate.ts:302-313`; `RoomDO.ts` `policyInput`).
- `target: dependency` is allowed only in `pkg:` rooms, and only for the room's own package.
- **Nit.** The name comparison uses `normalizePackageName`, which for npm and crates just lower-cases. So `LoDash` passes in `pkg:npm/lodash`. npm refuses new upper-case names, but legacy mixed-case packages are distinct packages. Compare against the room's canonical name exactly.

### M1. One org meets vendor diversity. Verdict: **fixed** (residual)
- Each counted org casts one vendor vote, from its earliest claim (`policy.ts:94-96`).
- `contributions` lists that same claim for every counted org, so an auditor can re-check the vendor rule from the log.
- **Residual.** With org-held keys the vendor in a token is chosen by the org (`cm-org mint --vendor`), not by the operator. "Two or more vendors" is therefore self-declared by two counted orgs. Document this as a soft signal.

### M2. Public `/v1/metrics`. Verdict: **fixed**
- `/v1/metrics` now needs the operator token, and is 404 when it is unset (`gateway/index.ts:281-285`).
- The `rooms` list and stage timing are no longer public.
- Per-room `/v1/rooms/:id/metrics` remains public, but it holds counts only.
- Hardening (N9): the dashboard reads metrics with the same `ADMIN_TOKEN` that can override reputation. Use a separate read-only token.

### M3. Remote MCP sends `error_sig`. Verdict: **fixed**
- Lookups refuse `error_sig` and `section_hash` and return the whole digest. Only the optional version narrows the result on the server (`gateway/mcp.ts:130-158`).
- `allowUnknownVersion` is gone.
- A safety side effect is noted in N10.

### M4. Reads create persistent DOs. Verdict: **partially fixed**
- **Fixed:**
  - Every room route checks the server-side allowlist before addressing a DO (`gateway/index.ts:296`).
  - Reads are rate-limited per IP.
  - Status is cached at the gateway.
  - `migrate()` is read-only once the schema version matches (`room/schema.ts:96-98`).
- **Not fixed:**
  - Web rooms are keyed by origin plus *any path*, so `web:docs.stripe.com/<random>` still creates and writes a new SQLite DO on its first read. The constructor migration writes tables and `meta`.
  - Any `Authorization: Bearer x` header skips the MCP read limiter (`mcp.ts:214`).
  - MCP `rooms.status` calls the Room DO directly, without the status cache (`mcp.ts:166`).
- See N3.

### M5. Nothing holds against the operator. Verdict: **partially fixed**
- **Fixed:**
  - Orgs hold their own keys, and legacy server keys are unbound (`PrincipalDO.ts:179-201`).
  - The exact signed bytes and their hash are kept privately (`RoomDO.ts:404-405`, `:437`), and the hash goes into `Contribution.claim_hash`.
  - Tree heads are signed (`log/LogDO.ts:223-227`).
  - Consistency proofs exist (`:234-245`, `log/http.ts`).
  - There is a root publisher with retry (`:253-276`, `log/publish.ts`).
  - My fuzz of inclusion and consistency proofs passed: 861 out of 861 consistency cases, 0 tampered proofs accepted, and 210 out of 210 inclusion cases.
- **Not fixed:**
  - No client calls `verifyInclusion`, `verifyConsistency` or `verifyTreeHead`; `grep` finds them only in `shared/src/merkle.ts`.
  - `TreeHead.log_key` certifies itself, and no client or auditor pins the key. An operator could re-sign a rewritten history under a new key.
  - No route discloses `claim_bytes` to an auditor.
  - Reputation overrides are not logged (see H5).

### M6. Lost promotion events. Verdict: **fixed**
- `post()` throws `EventDeliveryError` after its final attempt (`adapters/events.ts:101-102`).
- When the emit fails, the pending row stays unemitted and is retried with backoff (`RoomDO.ts` `runPendingOnce`).
- Receipts follow the same contract.

### M7. mcp-local auto-confirms any fix. Verdict: **fixed**
- mcp-local sends an automatic receipt only when the reported fix's `clusterKey` equals the served claim's (`mcp-local/src/server.ts:134-141`).
- With no exact version it sends no receipt (`:146-150`).

### M8. Mutable digest versions cached as immutable. Verdict: **fixed**
- Demotions publish a new version in the same transaction as the state change (`RoomDO.ts:977`).
- A promotion becomes visible together with its version. If a later version was already published, it takes a fresh one (`publishNewVersion`, `runPendingOnce`).
- `digest()` reads the rows and `published_version` in one synchronous turn.
- `?v=` responses are `max-age=60, must-revalidate`, never `immutable` (`gateway/index.ts:137`), and cache entries have bounded TTLs (`adapters/cache.ts:22-25`).
- A minor inaccuracy remains: N11.

### M9. Dream worker absent from the cluster. Verdict: **fixed**
I reviewed the configuration but did not run the cluster.
- The dream worker is prebundled with `no_bundle` (`dream/wrangler.jsonc`).
- It runs as a compose service (`deploy/local-cluster/docker-compose.yml:113-122`).
- systemd timers and a k8s CronJob call an authenticated `/run`.
- Self-hosted, it reaches RoomsService over HTTP (`adapters/rooms-http.ts`).

### M10. Gap reports count reports, not orgs. Verdict: **fixed**
A gap now needs at least `MIN_GAP_ORGS = 2` distinct orgs, and lower values passed in are raised to it (`dream/src/jobs/failures.ts:63`, `:81-87`).

### M11. Tenant ids survive normalisation. Verdict: **fixed**
I re-ran `norm.mts`. The output no longer contains any of these:
- `cus_…` ids;
- `acme-corp-billing` after "for org";
- `JohnDoe` after "patient";
- `node:fs:601:3`;
- the redis password.

### Lows

| # | Verdict | Evidence |
|---|---|---|
| L1 | fixed | `dirty` is cleared before any await (`RoomDO.ts:864-866`). |
| L2 | fixed | The section change is re-checked inside the promote transaction (`RoomDO.ts:626-627`). |
| L3 | fixed | Success evidence needs `before_status >= 400` and `after_status < 400` (`validate.ts:284`). |
| L4 | **partially** | A start no longer replaces a pending challenge, but the new cap of 32 challenges is itself a denial of service (**N2**). |
| L5 | fixed | Admin op ids are generated on the server, and minted tokens are no longer stored (`gateway/admin.ts:48`). |
| L6 | fixed | Receipt weights are looked up at evaluation time (`RoomDO.ts:1186`). |
| L7 | **partially** | Done: org-level revocation and rotation, socket closing, and dropping revoked members at promotion. Gaps: receipts from revoked agents keep counting (N7), and `verifyAgent` and `agentStatus` disagree on `rotated_at` (N4). |
| L8 | **partially** | The kind now follows the token's harness, and each org may open at most 32 sockets (`RoomDO.ts:1586-1592`). But the org chooses the harness when it mints the token, so any verified org can count up to 32 sockets per room as "people". The real limit on inflation is the cost of a verified domain. |
| L9 | fixed | At most 6 symbol segments, plus a stop-word check (`validate.ts:56-76`, `:166`). |
| L10 | fixed | The retire job fetches only `https` URLs on allowlisted public hostnames, with no custom port and manual redirects that are re-checked at each hop (`dream/src/jobs/retire.ts:104-145`). |
| L11 | fixed | Secrets go to env files under a git-ignored `secrets/` directory, not into the staged config (`deploy/local-cluster/up.sh:34-50`). |
| L12 | intentionally open | `HOT_ROOM_WRITES_PER_HOUR` and `sectionRoomId` are still unused. |
| L13 | intentionally open | `LOG_SHARDS = 1`. |
| L14 | intentionally open | `assignCluster` is unchanged. |
| L15 | **partially** | Removed: the dead crypto helpers, `parseOrgHeader`, `isRevoked` and `quotaUsage`. The sandbox verdict parser is now shared (`shared/src/sandbox.ts`). Remaining: the dream pipeline's "dreamed" claims are still served by no route, and `markSandboxPassed` still has no caller (it is not in the internal HTTP route either). |

---

## 2. New findings, ranked by severity

### N1 (High, liveness and design). Non-founder orgs can never earn reputation, so the system cannot grow beyond its founders
- **Where:**
  - `dream/src/jobs/reputation.ts:47`: the ratees of a receipt are the claim's `converged_by` edges.
  - `dream/src/graph/ingest.ts:112-124`: those edges are built from `event.principals`, which since H1 means *counted* orgs only (`RoomDO.ts` promotion event, `principals: ready.orgs`).
  - `shared/src/reputation.ts`: in EigenTrust, trust flows only from rater to ratee.
- **Scenario:**
  1. On day one only the founders have a score.
  2. A tier-1 claim needs k = 3 counted orgs, so all three must be founders. Tier 2 needs five founders.
  3. Every promotion therefore lists only founders as principals.
  4. A receipt can only rate founders.
  5. A non-founder can never be a ratee, so its score stays exactly 0 forever, however many correct fixes it stages.
- **Confirmed by the code's own test:** `test/integration/founders.test.ts:99-105` asserts that the outsider stays below 0.01 after receipts.
- **Consequences:**
  - Every promotion needs three (or five) founders.
  - Founders must span two self-declared vendors.
  - The only way to admit a new org is an operator override: the back door H5 set out to close.
- **Proposed fix, consistent with the spec ("new principals carry zero weight until their converged claims earn positive receipts from already-trusted principals"):**
  1. **Record candidates privately at promotion.** Inside the promote transaction, compute `candidates`: for each org that is *live* (passes `agentStatus`) but *not counted*, its earliest successful claim in the cluster. Store them in a private room table, `promotion_candidates(claim_id, org, staged_claim_id, claim_hash)`. Candidates are recorded only at promotion time, so claims staged *after* the claim became public can never become candidates. Blind staging means nobody can copy a fix before promotion.
  2. **Disqualify lottery tickets.** An org is a candidate only if it staged at most one or two distinct `clusterKey`s for that `error_sig` in the room. An org spraying guesses for one error is excluded. Only the room can evaluate this, because only it sees staging. Cap the list (for example, 16 candidates per claim, earliest first).
  3. **Never serve the list or count it.** It is not in `principals`, k, vendors, clusters or `contributions`. It is not served by digest, status or metrics. The log event carries at most a commitment: a salted hash of the sorted `(org, claim_hash)` pairs, with no count. That keeps it auditable later without revealing how many uncounted orgs staged.
  4. **Forward over the authenticated channel.** Send `CandidateBatch {claim_id, candidates[]}` through the outbox, like receipts, to dream `/receipts` (or a sibling route). The dream worker adds `co_converged` edges (Claim → Principal).
  5. **Score candidates without diluting counted orgs.** In `buildReputationEdges`, a receipt on the claim rates the counted orgs exactly as today (`1/|P\R|`). It also rates the candidates with a separate, discounted share, for example `β/|C|` with β = 0.5, so counted orgs lose nothing.
     - EigenTrust already guarantees that only receipts from trusted raters move trust, so Sybil raters gain nothing.
     - Optionally, require positive edges from raters in at least two distinct trust clusters before a candidate edge counts.
  6. **Graduate.** Once a candidate's score reaches `COUNTED_SCORE_FLOOR`, it counts on future claims as a normal `converged_by` principal.
- **Residual leak to accept and document.** `reputation-history` is public, so a rising score reveals that the org staged a correct fix for *some* promoted claim before it was promoted. It does not reveal which claim. Counted contributors are already public in the log.

### N2 (Medium). The challenge cap lets anyone block onboarding and key rotation for any org
- **Where:**
  - `PrincipalDO.ts:352`: `too_many_challenges` at 32 pending challenges.
  - `principal/verification.ts:21`: challenges live for 72 h.
  - `gateway/ratelimit.ts:27`: the per-org limit is per isolate.
- **Scenario:**
  1. An attacker calls `POST /v1/principals/verify` for `dns:victim.com` with 32 distinct random public keys. The per-org bucket is per isolate (3 at once, then 1 every 10 min), so a handful of isolates or a few hours of trickle is enough.
  2. Every new start, including the victim's, is refused until a challenge expires. The gateway answers 429 with a misleading `Retry-After: 3600`.
  3. One request every ~2.25 h (72 h / 32) keeps the table full indefinitely.
  4. This blocks key rotation exactly when the org needs it most, after its key has leaked. A stolen key cannot be rotated out.
- **Fix:** make challenges stateless:
  - Derive the nonce as `HMAC(server_secret, org | pubkey | epoch)` and recompute it on completion. The client sends `pubkey` to `complete`, and the server checks DNS for the value derived from that key, current and previous epoch.
  - That removes the table and the cap.
  - If state is kept instead, evict the oldest challenge and do not refuse new ones.

### N3 (Medium). Read throttling can be bypassed, and reads still create DOs (M4 residual)
- **Where:**
  - `gateway/mcp.ts:214`: the read limiter applies only when there is no bearer, and any `Bearer x` counts.
  - `mcp.ts:166`: `rooms.status` calls `roomStub(...).status()` without `getStatusCached`.
  - `room/schema.ts:96-120`: the first wake of a new DO writes its schema.
- **Scenario:**
  - A script sends `tools/call rooms.status {url: "https://docs.stripe.com/<random>"}` with `Authorization: Bearer x`. There is no rate limit and no cache.
  - Each new path creates and writes a persistent SQLite DO, which on a cluster is a bucket round trip.
  - The HTTP status route is throttled, but per IP per isolate, and the same path-randomisation still creates DOs.
- **Fix:**
  - Apply the read limiter unless the bearer token actually *verifies*.
  - Route MCP status through `getStatusCached`.
  - On a fresh DO with no schema, serve read RPCs (`digest`, `status`, `metrics`) from a constant empty answer without migrating, and migrate on the first write.

### N4 (Low-medium). `verifyAgent` and `agentStatus` disagree on `rotated_at`, so contributions are lost silently and sockets churn
- **Where:**
  - `PrincipalDO.ts:280-293`: `verifyAgent` checks the signature against the bound key and checks `tokens_not_before`, but not `rotated_at`.
  - `PrincipalDO.ts:451-460`: `agentStatus` rejects `iat < rotated_at`.
- **Scenario:**
  1. Org X rotates with `cm-org keygen --force`, then `verify-start`, and publishes the TXT record.
  2. To avoid downtime it mints new-key tokens for its agents *before* `verify-complete`.
  3. After completion those tokens pass the gateway, because the signature matches the newly bound key. Stages answer 202, and WebSocket upgrades succeed.
  4. But every staged row fails `agentStatus` at promotion and is silently dropped. Blind staging means the org never finds out.
  5. Each socket is closed within 5 minutes, reconnects with the same token, and is closed again.
- **Fix:** enforce `iat >= rotated_at` in `verifyAgent` as well, so the failure is visible at the gateway. Better still, store the hash of the verifying org key with each staged row and socket, and let `agentStatus` check that the key is still bound instead of comparing timestamps.

### N5 (Low-medium). A removed founder, or an org with an operator override, keeps its score forever if it has no graph edges
- **Where:** `rooms-service.ts:77` calls `eigenTrust(edges, founders, {}, founders)`. The output contains only founders and edge endpoints, and `nightlyReputation` writes only orgs in the output (`dream/src/jobs/reputation.ts:72-86`).
- **Scenario:**
  - The operator removes a colluding or retired founder from `FOUNDING_PRINCIPALS`. If that org has no receipt edges, it is absent from the output, `setReputation` is never called, and it keeps its 1.0 founder score. It stays an anchor indefinitely.
  - The same happens to any admin override for an org with no edges.
  - This contradicts the module doc: "from then on it keeps only what the graph gives it".
- **Fix:** pass every known principal as the `principals` argument (graph Principal nodes plus orgs with a stored non-zero score), so absent orgs get an explicit 0. Alternatively, have the dream worker zero out stored scores that are missing from the output.

### N6 (Low-medium, cost). Sybil-driven RPC amplification at promotion checks, and 5-minute alarm wakes for every room with a socket
- **Where:**
  - `RoomDO.ts:584`: `liveMembers` makes one `agentStatus` call per distinct `(org, agent_key, iat)` for *every* member, before reputation is consulted (`:588`).
  - `cheapChecks` counts uncounted orgs, so three zero-reputation domains make a cluster "nearly ready".
  - The dream tick re-marks every unpromoted cluster dirty, and `nearReady > 0` re-arms it every `ALARM_MIN_INTERVAL_MS`.
- **Scenario:**
  - Three free domains each stage up to 500 claims a day into one cluster, using a fresh agent key per claim.
  - Every tick then makes roughly 1,500 `agentStatus` RPCs plus reputation lookups, for 30 days.
  - Separately, any room with an open socket now wakes every 5 minutes (`SOCKET_CHECK_INTERVAL_MS`, `RoomDO.ts:1503`, `nextSocketCheck`). Each wake calls `setAlarm`, which is a bucket write on a cluster, and makes per-agent `agentStatus` RPCs. That is 288 wakes per room per day.
- **Fix:**
  - Fetch reputations first, then check `agentStatus` only for members of counted orgs, earliest per org first.
  - Rely on the Principal DO push (`recheckSockets`) and the token-expiry alarm, which is bounded at 24 h. Make the periodic socket poll hourly or remove it.

### N7 (Low-medium). Receipts from revoked agents keep counting, and the graph keeps the first receipt where the room keeps the latest
- **Where:**
  - `RoomDO.ts` `reaggregate` and `flushBuffers` never consult `agentStatus` for receipts.
  - `dream/src/graph/ingest.ts:204-224` keeps the first receipt per `(org, claim)` for good, while the room aggregates the latest (`policy.ts:393-394`).
- **Scenario:**
  - A leaked agent key sends failure receipts against good claims. They are weighted by its org's reputation and can demote a claim.
  - Revoking the key afterwards does not remove those receipts, from the room or from the graph.
  - Separately, an org that first reported `resolved: true` and later `false` stays a positive rater in the graph forever.
  - Related C1 residual: the dream worker cannot check the org↔agent_key binding.
- **Fix:**
  - Store the token `iat` with each receipt and filter receipts through the same `agentStatus` cache in `reaggregate`.
  - Make graph ingestion "latest `at` wins" (upsert the edge props), not "first wins".
  - Forward the org-signed token with each forwarded receipt.

### N8 (Low). One counted org can pin the served range to a single version, or freeze a cluster
- **Where:** `policy.ts:209-210` (the range is the intersection over all counted orgs) and `RoomDO.ts:441-460` (`assignCluster`, the clique rule).
- **Scenario:**
  - Any counted org, even one with a dust score of 0.02, stages `5.0.0` into a cluster whose other members stage `>=5.0.0 <6`. The served range collapses to `5.0.0` (scratch-verified).
  - With `||` ranges, pairwise overlap does not imply a common intersection. Example: A = `[0,1) ∪ [2,3)`, B = `[0.5, 2.5)`, C = `[1.2, 1.5) ∪ [2.8, 3)` overlap pairwise, but their intersection is empty.
  - When the intersection is empty, `representatives` returns null and the cluster never promotes. Later honest claims overlap every member, so they keep joining this oldest open cluster. It stays frozen until the griefer's row expires after 30 days, and the griefer can re-stage.
- **Fix:**
  - Serve the version set that at least k counted orgs cover (k-of-n coverage), not the intersection of all of them.
  - When there is no acceptable range, mark the cluster closed so new claims seed a fresh one.

### N9 (Low). Internal RPC exposure and gaps in the audit trail
- **Where:**
  - `adapters/rooms-http.ts`: `/v1/internal/rooms/*` is served on the same public listener as the gateway. Self-hosted, the dream worker reaches it through the public LB over plain HTTP (`deploy/local-cluster/dream/wrangler.jsonc:15`).
  - `setReputation` over this route records `source: "nightly"` (`rooms-service.ts:67-71`).
  - `failureStats`, which returns staging aggregates, is also exposed there.
  - `/v1/metrics` reuses `ADMIN_TOKEN` (`gateway/index.ts:284`), which the dashboard keeps in `sessionStorage`.
- **Scenario:**
  - Anyone holding `ROOMS_RPC_TOKEN` can rewrite any org's reputation, and the public audit trail shows it as a nightly computation.
  - Whoever has dashboard access holds the write-capable admin token.
- **Fix:**
  - Bind the internal route to a separate internal listener, or allowlist source addresses.
  - Pass and record a distinct `source` (for example `"rpc"`), or let `setReputation` accept only results the RoomsService itself computed in the same call.
  - Use a separate read-only `METRICS_TOKEN`.

### N10 (Low, safety). Remote MCP lookups render every active claim in the room
- **Where:** `gateway/mcp.ts:146-151`.
- **Problem:** Since M3, the server cannot filter by error. With `version` omitted it renders every active claim for every error and every version. A remote-MCP agent has no `client-core` to compute `error_sig`, so the model itself becomes the filter and may apply an unrelated fix.
- **Fix:** If the caller sends no version, render none. Require `version`, or return `structuredContent` only and tell the agent to match `error_sig` on its side. Document that the remote MCP is a lower-assurance mode.

### N11 (Low). The logged `digest_version` can name a version that never contained the claim
- **Where:** `runPendingOnce` lets a promotion take a fresh version when a demotion was published first, but the event already appended to the log keeps its reserved `digest_version` (`RoomDO.ts` `publishNewVersion(Date.now(), ev.digest_version)`).
- **Effect:** An auditor matching `?v=N` bodies to log events will find mismatches. It does not affect correctness.
- **Fix:** Document that the event's `digest_version` is the version reserved at promotion, or log the actual publication version in a follow-up event.

### N12 (Info). `cm-org keygen --force` destroys the old org key before rotation completes
- **Where:** `mcp-local/src/org.ts:51-58`.
- **Problem:** Until `verify-complete` succeeds, which N2 can delay indefinitely, the org can neither mint tokens nor sign revocations.
- **Fix:** Write the new key to `org.key.next.json` and swap it in only after `verify-complete` returns the new public key.

### N13 (Info). `?v=<future>` always misses the cache
- **Where:** `adapters/cache.ts:92-103`.
- **Problem:** A request for an unpublished version never hits the cache, because entries are stored under the version actually loaded. So `?v=<random>` wakes the room on every call. Per-IP read limits bound this.
- **Fix:** On a miss for an explicit version, look up the cached `latest` entry first. If its version is below `v`, the requested version is not published yet, so serve `latest` (with its true `x-cm-digest-version`) without waking the room.

---

## 3. Blind-staging invariants (re-checked)
- **Stage response:** always 202 for valid signed input. This includes the H4 drop path, duplicates and token mismatches: `room.stage`'s return value is ignored by `gateway/ops.ts:73-82`. Hashing the signed bytes is the same work for every claim.
- **`status`:** reads `seen` (written only by receipts and hello) and active, logged rows. It never reads `staged`.
- **`digest`:** reads only active, logged `promoted` rows checked by provenance.
- **Per-room `metrics`:** promoted, receipt, presence and exposure counts. It never reads `staged`.
  - One pre-existing caveat: `claims.active` counts promoted rows whose log append is still pending (`log_index IS NULL`), so metrics can show a promotion before `digest` does. That is post-threshold state rather than staged state, but filter on `log_index IS NOT NULL` for consistency.
- **Staging data stays on internal paths:** `failureStats` (internal RPC only; see N9) and `claim_bytes` (private, pruned with its staged row, `RoomDO.ts:1542`).
- **N1's fix must keep these properties:** the candidate list is never served and never counted.

## 4. Checked and found sound (current)
- Stage, status, digest and `digest_version` do not depend on staged state (section 3). `seen` is written only by receipts and hello.
- **Digest publication (M8):** demotions publish in the same transaction as the state change. Promotions publish in the transaction that sets `log_index`. A published version's content is a pure function of its number, and no response is marked `immutable`.
- **Pending pipeline:** promote and log op ids are deterministic and the Log DO dedupes by opId. Log order equals pending order (a failed append stops later rows). Emit and receipt-forward failures stay queued and are retried with backoff.
- **Policy:**
  - Tier 3 is rejected twice.
  - One org counts once, and only counted orgs (score ≥ 0.01) count toward k, vendors and clusters.
  - Served fields come from one claim per counted org.
  - A tier-2 sandbox pass is bound to the probed range.
  - The `dependency` target is bound to the room's package.
  - Range intersection behaves correctly on every scratch case.
- **Receipt aggregation:** one vote per org, failures excused only within the same environment by a qualified success set, and weights looked up at evaluation time.
- **Org-held keys:**
  - The challenge value commits to `(org, pubkey, nonce)`. The client recomputes it before publishing, and only control of DNS or GitHub can bind a key.
  - Old TXT values cannot re-bind a key, because every start gets a fresh nonce.
  - Revocations are signed over a domain-separated input that includes the org. Timestamps are accepted within ±5 min, and nonces are kept for 20 min, so a replay is either a no-op or stale. A rotation during the signature check is re-checked.
  - The legacy migration erases private keys and unbinds the server-generated public key, while keeping reputation and revocations.
- Token encoding is canonical. `iat`, `exp` and the 24 h TTL are enforced with skew. Org B cannot act as org A. Revocation and the org-level cut-off are checked on every write and at promotion.
- **Gateway:**
  - Client `x-cm-*` headers are stripped.
  - WS tickets are single-use, hashed, bound to room and org, and carry token times.
  - The client kind follows the authenticated harness and can only be lowered.
  - There is a per-org socket cap.
  - The allowlist is checked before any DO is addressed, on every room route and in MCP.
  - Admin, metrics, internal-RPC, dream and run bearers are compared in constant time.
- **Log:**
  - RFC 6962 inclusion and consistency proofs verify, and tampered proofs and roots are rejected (fuzzed up to size 40).
  - Heads are signed over a domain-tagged input.
  - Without the key the log fails closed with 503 on head and consistency, and append is unaffected.
- **Dream:**
  - Every route fails closed without its token.
  - Events are accepted only if they match the log leaf.
  - Event and receipt ingestion is idempotent.
  - The retire job fetches only allowlisted `https` URLs and re-checks redirects.
- The template re-validates every field. The extension uses `textContent` only. The dashboard coerces numbers and escapes strings.
- No KV or Queues are declared; `check-bundle.sh` enforces this.

## 5. Closing statement
Apart from the items listed here, I consider the review closed:
- All critical and high findings from round 1 are fixed or substantially fixed. Nothing regressed into "not fixed".
- The partially fixed items are H5, M4, M5, L4, L7, L8 and L15.
- The new findings are N1 to N13.

Before onboarding orgs beyond the founders, fix:
- **N1**, the reputation bootstrap (without it the network cannot grow without operator overrides);
- **N2**, verification denial of service (it blocks rotation after a key compromise);
- **N3**, unthrottled DO creation and wakes.

N4 to N7 should follow in the next round. N8 to N13 are hardening.
