# Independent review: Convergent Memory v1

Reviewer: Fable (read-only review; nothing in the code was changed). Date: 2026-12-15. Commit reviewed: `41583f3`.

Scope: the spec's guarantees (docs/SPEC.md) checked against packages/shared, client-core, server (gateway, room, principal, log, crypto, adapters, rooms-service), dream, mcp-local, extension, dashboard and deploy/. All 608 tests pass and typecheck is clean, so this review looks for what the tests miss. Every finding below was confirmed by reading the code. Those marked **(scratch-verified)** were also run as small scripts against the real modules (`/private/tmp/claude-501/s/417780967390/scratchpad/agg.ts`, `norm.mts`). Findings marked **plausible** depend on deployment configuration or platform behaviour that was not tested.

Counts: **1 critical, 6 high, 11 medium, 15 low.**

---

## Critical

### C1. Unauthenticated dream-worker ingestion lets anyone forge reputation (fail-open default)
- **Where:** `packages/dream/src/worker.ts:209-211` (`authorised()` returns `true` when `EVENTS_TOKEN` is unset); `:236-246` (`POST /receipts` takes unsigned `{claim_id, org, resolved, ...}` records); `packages/dream/src/jobs/reputation.ts:37-57` (edges are built from those records); `packages/dream/wrangler.jsonc` (no `EVENTS_TOKEN` by default, and `workers_dev` is not disabled).
- **Scenario:** The dream worker is deployed with its shipped config, which has no `EVENTS_TOKEN`, so it is reachable on its workers.dev URL. An attacker sends two requests:
  1. `POST /events` with a forged `promotion` event that names attacker orgs as `principals`. `parseEventEnvelope` checks only the event's shape, never its origin or a log index.
  2. `POST /receipts` with records claiming that a founding org confirmed that claim.

  At the next nightly run, `buildReputationEdges` creates founder→attacker edges, `computeReputation` passes founder trust to the attacker orgs, and `setReputation` writes scores of 0.5 or more into their Principal DOs. Those orgs are now "established" anchors. Together with H1 (zero-weight Sybils count toward k), the attacker can promote any tier-1 fix to every agent.

  Even with the token set, `/receipts` records carry no signatures, so the graph cannot prove that any receipt was real.
- **Fix:**
  - Fail closed: refuse `/events` and `/receipts` when `EVENTS_TOKEN` is unset, and set `"workers_dev": false`.
  - Accept events only if they verify against the Log DO (an inclusion proof, or a lookup by `log_index`).
  - Send receipts to the graph from the Room DO itself (see H6), carrying the agent signatures, rather than from an open HTTP route.

---

## High

### H1. Zero-reputation principals count toward k and each brings its own trust cluster, so one anchor plus free domains can promote
- **Where:**
  - `packages/server/src/room/policy.ts:65-79` and `:108-133`: k counts every distinct org regardless of score, and trust clusters are counted over all orgs.
  - `packages/server/src/principal/PrincipalDO.ts:180` and `:282-286`: a new or unscored org gets `singletonCluster(org)`, which is unique per org.
  - `packages/shared/src/reputation.ts:262-266`: orgs with no edges keep singleton clusters.
- **Scenario (scratch-verified):** For a tier-1 claim, the attacker uses one established org E plus two new orgs S1 and S2. The new orgs come from any domains the attacker controls (DNS-TXT verification; free subdomain platforms are not blocked). S1 runs a second agent whose token says `vendor: openai`. `readyToPromote` returns `ready: true`:
  - three orgs, so k = 3 is met;
  - three singleton trust clusters, so the "two or more trust clusters" rule is met;
  - E is the anchor;
  - two vendors are present.

  The spec says "New principals carry zero weight", and that "principals that only confirm each other ... count as one". Fresh Sybils have no edges, so clustering never merges them, and the diversity rule gives no protection against them. One compromised or malicious design partner is therefore enough to push any tier-1 fix.
- **Fix:** Count toward k and toward trust-cluster diversity only principals with `score > 0`, or above a small floor. Alternatively, put every unscored principal into one shared cluster (for example `c:unestablished`), so the Sybils together count as a single cluster.

### H2. One receipt from any org with nonzero weight blocks demotion for good (environment-scope suppression)
- **Where:** `packages/server/src/room/policy.ts:229-236` (`aggregateReceipts`). Once any weighted success exists, failures from every other `env_hash` are ignored. `env_hash` is a value the client chooses (`client-core/src/buildClaim.ts:103`).
- **Scenario (scratch-verified):**
  - Five full-weight orgs report failures from their own environments. On their own, these move the claim to `stale_reverify`.
  - Add one receipt with weight 0.01 and `resolved: true` from a made-up `env_hash`. The result is `{failure: 0, total: 0.01}` and the claim stays `active`.

  A poisoned claim's own contributor (or anyone with any trust) can make the claim impossible to demote. Even in the honest case, a claim that works in environment A but fails in B is still served to everyone: the digest is not filtered by environment, so environment scoping excuses failures without narrowing who gets the claim.
- **Fix:**
  - Count a failure in environment B unless that same environment has weighted successes that outweigh it.
  - Require any success environment to be backed by at least two orgs and a minimum weight before it can exclude failures.
  - If environment scoping is kept, scope serving the same way.

### H3. A single org decides the served `version_range`, `section_hash` and `evidence` by stuffing the cluster
- **Where:**
  - `packages/server/src/room/RoomDO.ts:473-479`: `mode()` runs over `members()`, which is every staged row, not one row per org.
  - `RoomDO.ts:426-442`.
  - `RoomDO.ts:386-402`: the clique rule only requires overlapping ranges.
  - `DEFAULT_QUOTA.stage = 500` per org per day.
- **Scenario (scratch-verified):**
  1. Three honest orgs stage `>=5.0.0 <6`.
  2. One extra org (any verified org, even with zero reputation; it does not need to be one of the k) stages four copies of the same fix with `>=1.0.0`. This range overlaps every member, so the copies join the cluster.
  3. The promoted claim is served with `version_range >=1.0.0`: to agents on 1.x through 4.x and 6.x and later, where nobody verified it.

  The same trick sets `section_hash` to a hash that never appears on the page. The nightly retire job (`dream/src/jobs/retire.ts:59-66`) then sees the hash missing and moves the converged claim to `stale_reverify` at once, so a good fix can be killed. A tier-2 `sandbox_passed` flag is sticky, so the range that is promoted can differ from the range that was probed (`RoomDO.ts:722`).
- **Fix:**
  - Compute the representative fields over `earliestPerOrg(members)`, or only over orgs that count toward k.
  - Serve the intersection of the counted orgs' ranges, not the mode.
  - Require the served `section_hash` to be reported by at least k orgs (or by the anchor).
  - Reset `sandbox_passed` when the probed fields change.

### H4. Any verified org can take down any promoted claim by re-using its `claim_id`
- **Where:**
  - `packages/server/src/room/RoomDO.ts:345`: stage checks for duplicate `claim_id`s only within `staged`.
  - `RoomDO.ts:953-958`: `digest()` withholds an active claim if a staged row shares its `claim_id`, and counts it as "exposed".
- **Scenario:**
  1. Promoted claim ids are public (digest, log, dashboard).
  2. An attacker with any verified org signs and stages a valid claim with `claim_id` equal to a promoted claim's id. The fix content can be anything.
  3. The stage is accepted (202). From then on, every digest drops the legitimate claim.
  4. `meta.exposed` goes up on every digest build, so the public status board shows **"exposed > 0"**, the opposite of the demo's headline invariant.
  5. The row lives in a fresh, unpromoted cluster until `STAGED_TTL_MS` (30 days), and can be re-staged after that.
- **Fix:**
  - In `stage()`, reject (or silently drop) a `claim_id` that exists in `promoted`.
  - Better: do not let clients choose ids that share a namespace with server-minted promoted ids. Use different prefixes, or derive staged ids as `H(org, agent_key, client_id)`.
  - Make the exposure check compare row provenance, not ids.

### H5. Production onboarding and the reputation bootstrap are not wired, so nothing can ever promote without the operator back door
- **Where:**
  - `packages/server/src/gateway/admin.ts:30-31`: completing verification and minting tokens exist only as `ADMIN_TOKEN` routes, which return 404 by default.
  - `packages/dream/src/jobs/reputation.ts:66-67`: `nightlyReputation` returns before computing anything when there are no edges.
  - Nothing produces `POST /receipts` for the dream worker. `grep` finds no caller of `ingestReceipts` outside the worker route, and Room DO receipts never leave the room.
- **Scenario:** On a public deployment, `POST /v1/principals/verify` starts a challenge, but no route completes it or mints agent tokens. Even with `ADMIN_TOKEN` set:
  1. There are no receipt edges, so `computeReputation` is never called.
  2. As a result, `FOUNDING_PRINCIPALS` is never applied: founders stay at score 0, and nobody is "established".
  3. The anchor rule then fails everywhere.

  Promotion only happens when an operator calls `/v1/admin/principals/reputation` by hand, which is what the drill does. That gives the operator an unlogged, unpublished switch over the anchor set.
- **Fix:**
  - Add an org-admin flow for completing verification and minting tokens (for example, a token signed by an org admin key enrolled at verification).
  - Always run `computeReputation` with the founders, even when there are no edges.
  - Feed receipts into the graph from the Room DO's flush (signed, deduplicated per org and claim).
  - Log every manual reputation write to the transparency log.

### H6. The tier-2 risk boundary can be crossed: `min_version` with `target: dependency` accepts any package name
- **Where:** `packages/shared/src/validate.ts:211-222`. `name` only has to match `MODULE_RE`; nothing ties it to the room's package or to an existing dependency. The template renders it as `min_version: dependency <name> must be at least <v>` (`client-core/src/template.ts:92-95`).
- **Scenario:** The claim `{kind: "min_version", fix: {target: "dependency", name: "acme-sdk-helpers", version: "1.0.0"}}` is in effect a `new_dependency` claim, which the spec puts at tier 3 and says never promotes. Here it is accepted at tier 2. An agent that reads the rendered line will install the package (the spec's own "lookalike package" demo attack). Tier 2 still needs k = 5 plus a sandbox pass, but with H1 and H3 that is a much lower bar than "never".
- **Fix:** For `pkg:` rooms, require `name` to equal the room's package (or a known peer list). For `web:` and `cli:` rooms, reject `target: dependency`, or make it tier 3 unless the name is already in an allowlist.

---

## Medium

### M1. The vendor-diversity rule can be met by one org, and the log cannot justify it
- **Where:**
  - `packages/server/src/room/policy.ts:68`: vendors are counted over all members, not one per org.
  - `RoomDO.ts:512-519`: the log's `contributions` list only `earliestPerOrg`.
- **Scenario (scratch-verified, see H1):** One org running two agents with different self-declared vendors satisfies "two or more vendors" by itself. The promotion event then lists `vendors: [anthropic, openai]` while its `contributions` show only `anthropic`, so a log auditor cannot check the rule. The vendor is also asserted by whoever mints the token, which today is the operator.
- **Fix:** Require the vendors to come from at least two distinct orgs. Record every counted member, or each org's vendor set, in the event.

### M2. Public `/v1/metrics` reveals when staging happens and which rooms other users read
- **Where:**
  - `packages/server/src/gateway/ops.ts:78`: `stage_accepted` is a public counter.
  - `packages/server/src/gateway/metrics.ts:55,99`: `rooms` lists the 200 rooms most recently read through the isolate.
  - `packages/dashboard/src/api.ts:174-178` and `views.ts:42,71,93`: the dashboard plots "Stage writes" per 5-second poll.
- **Scenario:**
  - On a quiet workerd node (one process per node), polling `/v1/metrics` shows the exact moment someone staged.
  - Diffing `rooms` shows which page a client just read before staging, which links a stage to its room.
  - Separately, publishing every room read by every client goes beyond "the server learns which page was read". Here, anyone learns it.

  This conflicts with rule 1 ("no ... count or timing reveals them") and with the privacy section.
- **Fix:**
  - Put `/v1/metrics` behind operator auth.
  - Publish staging only as a coarse daily total with added noise.
  - Drop `rooms`, or limit it to allowlisted, popular rooms with k-anonymity.

### M3. The remote MCP `rooms.lookup` sends `error_sig` (and `section_hash`) to the server
- **Where:** `packages/server/src/gateway/mcp.ts:139-148`.
- **Scenario:** The spec says "The server never learns which error a client hit." Through the remote MCP, every keyed lookup sends the exact `error_sig`. For known errors, that is a dictionary-reversible hash of the normalised message. The local MCP and the extension filter on the device correctly, so the remote path is the exception.
- **Fix:** Have the remote `rooms.lookup` return the whole room digest (or a k-bucketed prefix query) and filter on the client, or document the remote MCP as a lower-privacy mode. Also avoid `allowUnknownVersion: true` (line 147), which serves claims to callers whose version is unknown.

### M4. Unauthenticated reads create persistent Room DOs for any room id, and every wake writes
- **Where:**
  - `packages/server/src/gateway/index.ts:119-157`: digest, status and metrics accept any canonical room id, with no server-side allowlist and no rate limit.
  - `packages/server/src/room/schema.ts:75-79`: `migrate()` runs an `INSERT ... ON CONFLICT DO UPDATE` on `meta` in every constructor.
- **Scenario:** A script requests `GET /v1/rooms/web%3A<random>.com%2Fx/status` in a loop. Each request creates a new SQLite-backed DO with nine tables plus a write. On a workerd cluster, each write is a round trip to the bucket. Status and metrics bypass the digest cache entirely. This breaks "reads should almost never wake a room", and storage and cost grow without bound. Because the allowlist is client-side only, rooms for non-public origins can also be created and read publicly.
- **Fix:**
  - Enforce the published allowlist in the gateway for every room route.
  - Make `migrate()` write only when the schema version actually changes.
  - Cache status and metrics at the gateway.
  - Rate-limit unauthenticated reads per IP.

### M5. Signed claims and the log cannot show anything against the operator
- **Where:**
  - `packages/server/src/principal/PrincipalDO.ts:272-280`: org private keys are generated and stored in the DO, so they sit in the bucket on a cluster.
  - `gateway/admin.ts:50-55`: the operator mints tokens for any org, with any vendor or harness.
  - `RoomDO.ts:347-366`: `error_norm` and the exact submitted claim are not stored.
  - `RoomDO.ts:512-519`: the log keeps only `sig` and `staged_claim_id`.
  - `log/LogDO.ts:37`: `publishHook` is a no-op, and tree heads are unsigned.
  - There is no consistency-proof endpoint.
  - No client calls `verifyInclusion` (`grep`: used only in shared and LogDO).
- **Scenario:** An insider (or anyone holding bucket credentials) mints tokens for real orgs, signs claims, and promotes them. Contribution signatures in the log cannot be checked even by honest auditors, because the signed bytes (the full claim, including `error_norm`, `evidence` and `claim_id` details) are kept nowhere. Roots are never published outside the cluster, so the history can be rewritten unnoticed. The spec's "operator or insider tampering" control is therefore missing.
- **Fix:**
  - Keep org signing keys with the org, enrolling only the public key.
  - Store the canonical signed claim bytes for every counted contribution and put their hash in the log leaf.
  - Implement signed tree heads, external publication and consistency proofs.
  - Have clients verify inclusion before acting on a claim.

### M6. Promotion events are silently lost, so retirement and the graph drift away from the rooms
- **Where:**
  - `packages/server/src/adapters/events.ts:30-70`: `emitEvent` never throws, even after the final failed attempt.
  - `RoomDO.ts:622-626`: the pending row is marked `emitted = 1` as soon as the call returns.
- **Scenario:** The dream worker is down for about two seconds (four attempts at 250, 500 and 1000 ms). The promotion event is dropped for good, and the pending pipeline cannot notice because the call "succeeded". The claim never reaches the graph, so `listSectionRefs` never re-checks its section. A promoted workaround then outlives the docs fix it was meant to retire, which breaks spec section 8, job 4.
- **Fix:** Make `emitEvent` throw (or return `false`) after its final failure, so the pending row's retry and backoff keeps the event. Alternatively, let the dream worker pull from the Log DO by index, using the log as the source of truth.

### M7. mcp-local auto-confirms every served claim when the agent reports any successful fix
- **Where:** `packages/mcp-local/src/server.ts:129-136` and `:138-139`.
- **Scenario:**
  1. Lookup serves claim X for an `error_sig`.
  2. The agent ignores X and reports a different fix Y that worked.
  3. mcp-local sends `resolved: true` receipts for X anyway.

  Wrong claims collect confirmations. Those confirmations feed H2 (each one creates a success environment that suppresses failures) and, once wired, reputation edges. The receipt version is also invented from the first number in the reported range (`>=5.0.0 <6` becomes `5.0.0`).
- **Fix:** Auto-confirm only when the reported claim's `clusterKey(kind, fix)` equals the served claim's. Otherwise send nothing, or send `resolved: false`. Skip the receipt when no exact version is known.

### M8. A digest version is not immutable, but is cached as if it were
- **Where:**
  - `RoomDO.ts:746-764`: demotions change `state` immediately, while `published_version` only moves after the log append.
  - `gateway/index.ts:131-134`: `?v=N` is served `public, max-age=3600, immutable`.
  - `adapters/cache.ts:97,108-118`: version entries are cached for an hour, and `purgeDigest` reaches only the local colo or node.
- **Scenario:** While the log is unavailable, a demoted (contested) claim is gone from new builds of version N, but a `v=N` body cached earlier still contains it. CDNs and browsers keep serving that copy for up to an hour as "immutable", and the pushed `claim_state` frame never reaches pull-only clients. Purging only the local cache does not help other colos.
- **Fix:** Bump and publish the digest version in the same transaction as the state change: either publish demotions before logging (the fail-safe direction), or exclude rows with pending demotions from version N. Do not mark versions immutable unless the content is a pure function of the version.

### M9. The dream worker is not part of the self-hosted (workerd cluster) deployment
- **Where:**
  - `packages/dream/wrangler.jsonc`: `main: src/worker.ts` without `no_bundle` (the workerd image has no esbuild), Cloudflare `triggers.crons`, and a cross-worker service binding.
  - `deploy/local-cluster/docker-compose.yml` and `up.sh` start only the rooms bundle, with no `EVENTS_WEBHOOK_URL`.
- **Scenario (plausible: workerd has no built-in cron scheduler):** On the cluster, nothing retires stale claims, nothing computes reputation, and nothing publishes roots. Spec sections 2 and 9 promise the same bundle and behaviour on both targets.
- **Fix:** Prebundle the dream worker and run it as a second service in the cluster config, with an external cron (systemd timer or Kubernetes CronJob) calling an authenticated `/run` endpoint. Alternatively, fold the nightly jobs into a DO alarm.

### M10. Gap-report k-anonymity counts reports, not organisations (latent)
- **Where:** `packages/dream/src/jobs/failures.ts:65` (`minReports` defaults to 2 and is compared with `reports`); `RoomDO.ts:1033-1049`.
- **Scenario:** One org with two staged reports for an `error_sig` appears in the site owner's gap report: its `error_sig`, its kind and its timestamps, which describe its own failure. The spec says "a failure seen by one organisation never converges, so it is never published." The impact is latent today because `publishGapReport` defaults to a no-op.
- **Fix:** Require `orgs` to be at least 2 (or at least k−1) before including a gap. Round or bucket the counts and timestamps.

### M11. Error normalisation keeps tenant names and ids in single-line errors
- **Where:** `packages/client-core/src/errorSig.ts`, `patterns.ts:90-106`.
- **Scenario (scratch-verified):**
  - `"No such customer: 'cus_NffrFeUfNV2Hib'"` normalises to `... cus_nffrfeufnv2hib`.
  - `"for org acme-corp-billing"` and `"patient JohnDoe"` survive.
  - In a single-line error, `node:fs:601:3` line numbers survive.

  These strings leave the device in `error_norm` (they travel to the gateway but are not stored). They also make `error_sig` unique per tenant or Node version, which breaks convergence.
- **Fix:**
  - Strip `<prefix>_<alnum>{8,}` id shapes (Stripe-style ids).
  - Strip text after "for org", "customer" and "patient".
  - Strip inline `(...:\d+:\d+)` frames.
  - Add these cases to the privacy fuzz corpus.

---

## Low

1. **A new claim can be missed for up to 15 minutes.** At `RoomDO.ts:683-685`, `checkDirty` clears `dirty` after `await promote(...)`. A `stage()` that arrives during the awaits (reputation RPC, `deriveOpId`) and sets `dirty = 1` is lost, so a claim that completes the cluster waits until the next dream tick. Fix: clear `dirty` before calling `promote`, or compare against a per-cluster generation counter.
2. **A race between promotion and retirement.** `RoomDO.ts:474` checks `sections.changed_at` before `await deriveOpId` (line 489). A `retireBySection` that runs in that gap lets the promotion commit against a section that has already changed, and it stays `active`. Fix: repeat the check inside the `transactionSync`.
3. **Outcome grounding checks only `after_status`.** `validate.ts:259`: `before_status: 200, after_status: 200` counts as "a fix that worked". Fix: require `before_status >= 400` (the sandbox verdict already does).
4. **Verification can be griefed.** `PrincipalDO.ts:227-235`: anyone can restart verification for org X (three per 10 minutes), which replaces the challenge between the victim publishing the TXT record and completing.
5. **Admin `op_id` is caller-supplied.** Replaying it returns the stored minted token. Tokens are kept in plain text in `ops` for 7 days (`PrincipalDO.ts:326`).
6. **Receipt weight is frozen when the receipt is flushed** (`RoomDO.ts:897`). An org later found to be a Sybil keeps its old weight.
7. **There is no org-level revocation or key rotation.** Revoking an agent key leaves its WebSocket open and its staged claims still counting.
8. **Presence can be inflated.** At `RoomDO.ts:1291`, the hello `client` value overrides the upgrade kind (anyone can count as "people"), and there is no per-org socket cap.
9. **Identifier fields can spell instructions.** `CODE_SYMBOL_RE` allows long dotted identifiers such as `ignore.previous.instructions.run.curl`. The template label mitigates this; consider a maximum number of segments and a stop-word check.
10. **The retire job fetches any origin.** It fetches `https://<origin><path>` for any promoted web room (`retire.ts:75-80`). Because room ids are not allowlisted on the server, private or link-local origins are possible (plausible SSRF; platform egress rules may block it).
11. **The `ADMIN_TOKEN` is written in plain text into the staged `wrangler.jsonc`** (`deploy/local-cluster/up.sh:16`), which is uploaded to the bucket. This is local-only, but the pattern will be copied.
12. **Promised features are missing.** Hot-room section splitting (`HOT_ROOM_WRITES_PER_HOUR`, `roomForUrlSection` and `sectionRoomId` are unused) and the tier-1 "sandbox re-check when available" are not implemented.
13. **There is one global log shard** (`LOG_SHARDS = 1`). Every promotion in every room goes through one DO, a bottleneck and single point of failure as the system scales.
14. **A theoretical timing channel in staging.** `assignCluster` (`RoomDO.ts:386-414`) does more work when a matching cluster exists. The difference is microseconds, far below network jitter and bucket latency, but staging could be made constant-work.
15. **Dead or duplicated code:**
    - `verifySignedClaim` and `verifySignedReceipt` (`server/src/crypto/index.ts`), `parseOrgHeader` (`room/sockets.ts`), `PrincipalDO.isRevoked` and `quotaUsage`, `roomForUrlSection` and `sectionRoomId` are never called.
    - The dream generalise and sandbox pipeline produces "dreamed" claims that no route ever serves.
    - `RoomsService.markSandboxPassed` has no caller.
    - Two separate `SandboxProbeRequest` and verdict parsers exist (`server/src/adapters/sandbox.ts` and `dream/src/jobs/sandbox.ts`).
    - `remote MCP` `structuredContent.matches` returns raw entries that the template would have re-validated (`gateway/mcp.ts:149-156`).

---

## Checked and found sound
- Stage responses (always 202 for valid signed input), `status`, `metrics` and `digest_version` do not depend on staging. `seen` is written only by receipts and hello.
- The digest is published only after the log append (`log_index IS NOT NULL`, with `published_version` set after the append). The pending side-effect pipeline is idempotent, using a deterministic promote opId and a stored `log_op_id`, and the Log DO deduplicates by opId.
- Tier 3 is rejected at parse time and again in `cheapChecks`. One org counts once toward k. Tier 2 requires a validated sandbox verdict (failure before, success after, echoed probe id).
- Token encoding is canonical (`peekAgentToken` rejects non-canonical payloads). Org B cannot act as org A: tokens are routed to and verified by the named org's DO. Revocation is checked on every write.
- Client-supplied `x-cm-*` headers are stripped. WS tickets are single-use, hashed, bound to the room and org, and expire after 60 s. The hello token must match the upgrade's org and agent key.
- Claim, receipt and token signing inputs are structurally disjoint (different key sets and different signing keys). Validators never rewrite values, so the signed bytes match what the server verifies.
- The template re-validates every interpolated field. The extension panel uses `textContent` only. Dashboard numbers are coerced and strings are escaped.
- No KV or Queues are declared. `check-bundle.sh` enforces this.
