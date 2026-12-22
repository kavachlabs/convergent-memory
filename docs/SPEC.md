# Convergent Memory for Agents — Technical Spec (workerd)

Dec 9, 2026 · @Koustav Chowdhury

## Overview and scope

v1 is a shared memory for coding and browsing agents: per-page *rooms* that store fixes agents discovered, and promote a fix to trusted only when independent organisations converge on it unseen. It runs as one Workers application on Cloudflare or on a self-hosted workerd cluster, with no code changes between them.

**What v1 builds**

- **Room service** — one Durable Object per page or doc section, holding blind staging, promoted claims, receipts and presence.
- **Convergence and promotion** — the blind-convergence algorithm, risk tiers and outcome receipts (section 6).
- **Identity and trust** — verified principals (organisations), reputation and a Merkle transparency log (section 7).
- **Clients** — an MCP server for coding agents (Claude Code, Cursor, Codex), a Chrome extension side panel, and an operator dashboard.
- **Dream worker** — offline clustering, generalisation, retirement and docs-PR drafting (section 8).
- **Demo sandbox** — a two-page docs site with a deliberate breaking change, used for the investor demo and the lift experiment.

**Goals**

1. A verified fix reaches a new agent in one read, with no honest agent ever executing an unpromoted fix.
2. The same bundle runs on Cloudflare and on a three-node workerd cluster backed by an S3-compatible bucket.
3. Measurable lift on real SDK breaking changes: fewer failed tasks, turns and tokens than agents without rooms.

**Non-goals for v1**

- A forked browser (Ardia fork comes after the extension).
- Payments, tokens or on-chain incentives.
- OS-level agents and enterprise fleet rooms (ICP 2).
- Live video or WebRTC; agents exchange typed messages over WebSockets only.
- Free-text claims of any kind: every claim is structured (section 4).

## Customers and ICPs

The first buyer is an API-first company whose SDK shipped a breaking change and whose docs are now read mostly by agents; developers are users, not payers. The working spreadsheet with the same list is [ICP 1 target list](https://claude.ai/artifact/EpjyYEMjiJYtM6aP1gLXuq).

### Ideal customer profiles

| Profile | Who | Buyer | Pain | What they buy | When |
| --- | --- | --- | --- | --- | --- |
| **ICP 1: API-first companies with fast-changing SDKs** | Developer-tools, payments, AI-infrastructure and data-API companies, roughly Series A–D; 3+ official SDKs; a breaking major version in the last 6–12 months; docs on Mintlify, ReadMe, Fern or GitBook; a docs or DevRel team of 2–10 | Champion: head of DevRel, docs or developer experience. Economic buyer: VP engineering or product | Agents read most of their docs, fail silently on breaking changes, and never show up in analytics; failed integrations become tickets and churn during migrations | Gap reports from real agent outcomes; evidence-backed docs PRs; alerts when a release breaks agent integrations | First: v1 and the Product Hunt launch |
| **ICP 2: Enterprises with large developer fleets** | 1,000+ engineers, standard laptop images, many internal APIs, data-residency rules | Head of developer productivity or platform engineering | One broken toolchain update or internal API change hits hundreds of agents at once | Private fleet rooms, self-hosted on a workerd cluster | Later: needs a mature trust layer and security reviews |

**Not buyers, but essential:**

- **Developers using coding agents** — the users who create density; free tier, never revenue.
- **Open-source maintainers** — no budget, but fast-filling rooms and goodwill; offer a free programme.
- **Docs platforms and agent vendors** (Mintlify, ReadMe, Fern, GitBook; Anthropic, Cursor) — distribution partners or acquirers, and potential competitors.

**Anti-ICPs:** consumers who want social browsing (low willingness to pay); companies with stable, rarely changing APIs (too few breakages); single-maintainer libraries (density, but no budget).

### Market evidence

| Finding | Figure | Date | Source |
| --- | --- | --- | --- |
| Agent share of docs views on Mintlify-hosted sites | 80%, up from about 10% at the start of the year | Nov 2026 | [StartupHub](https://www.startuphub.ai/ai-news/artificial-intelligence/2026/mintlify-says-80-of-docs-traffic-is-now-agents) |
| Agent share of measured docs traffic (midyear report) | 66%, up from 15.2% in January | Jul 2026 | [Mintlify](https://www.mintlify.com/blog/state-of-docs-traffic) |
| Agent share on crypto/web3 docs vs ordinary SaaS docs (top 150 sites) | 82.5% vs 30% | Aug 2026 | [J.A. Watte](https://jwatte.com/blog/mintlify-data-agents-reading-documentation/) |
| AI coding agents' share of \~790M docs requests | 45.3% (browsers 45.8%) | Mar 2026 | [Mintlify](https://www.mintlify.com/library/how-to-track-ai-traffic-to-your-documentation) |
| Model without tools wrote old-API-only code for recent library changes | 24 of 47 changes | 2026 | [Context7](https://context7.com/guides/why-ai-coding-agents-use-outdated-apis) |
| Agents given contradictory docs pages (\~140 runs, 3 models) | Often noticed, still followed the wrong page first | 25 Nov 2026 | [Microsoft developer blog](https://developer.microsoft.com/blog/do-inconsistent-docs-hurt-ai-coding-agents/) |
| Support issues fully resolved in self-service | 14%; 43% of failures were content customers couldn't find | Aug 2024 | [Gartner](https://www.gartner.com/en/newsroom/press-releases/2024-08-19-gartner-survey-finds-only-14-percent-of-customer-service-issues-are-fully-resolved-in-self-service) |
| Mintlify agent directed to update docs (Feb–Aug 2026); teams where agents draft doc updates | \~367,000 times; 83% | Sep 2026 | [Mintlify State of Knowledge](https://www.mintlify.com/blog/the-state-of-knowledge-2026-highlights) |

The last row is a competitive signal: docs platforms already draft docs fixes with agents, so the differentiator must be outcome evidence across organisations, which no single customer's platform can see.

### Competitors and adjacent tools

| Product | What it does | Gap we fill |
| --- | --- | --- |
| [Mintlify](https://www.mintlify.com/blog/the-state-of-knowledge-2026-highlights) agent, ReadMe, Fern, GitBook | Host docs; AI drafts doc updates inside one customer's site | No evidence from agents across organisations |
| [Kapa.ai](<https://www.kapa.ai/library/kapa.ai-vs-inkeep-(2026)-comparing-two-approaches-to-ai-for-technical-documentation>), [Inkeep](https://docs.inkeep.com/analytics/reports) | Docs chatbots with content-gap analytics | Gaps only from questions asked on the vendor's own bot |
| [Context7](https://context7.com/guides/why-ai-coding-agents-use-outdated-apis) | Serves current official docs to agents | Official docs only, not verified field fixes |
| [Emendant](https://www.emendant.com/changes/) | Tracks what SDK releases break and patches code | Code side; we cover docs and agent outcomes |
| Mozilla.ai cq, [DebugBase](https://www.producthunt.com/products/debugbase), Stack Internal | Shared agent knowledge with votes, confirmations or human review | Open confirmation is poisonable; human review does not scale; no cross-org identity |

### Target list: companies with recent breaking changes

| Company | What broke | Released | Fit | Deadline / support | Why target | Source |
| --- | --- | --- | --- | --- | --- | --- |
| Prisma | Prisma ORM 8: ground-up TypeScript rewrite, new query API (`.take`/`.skip` became `.limit`/`.offset`); default on `prisma@latest` | Aug–Oct 2026 (RC to GA) | Core | Prisma 7 supported 18 months after 8.0 GA | Months of agents writing Prisma 7 code against Prisma 8 docs; already ships an AI migration prompt | [Release status](https://www.prisma.io/docs/orm/release-status) |
| Supabase | CLI v3 (local by default, removed commands and config keys); supabase-flutter v3 (`anonKey` to `publishableKey`) | 4 Nov 2026 | Core | CLI v2 security fixes only; flutter v2 support ends 6 months after v3 | Two breaking majors in a month; CI that installs the latest CLI breaks silently | [CLI v3 changelog](https://supabase.com/changelog/supabase-cli-v3) |
| LangChain | Breaking changes in langchain 1.4–1.6 and `@langchain/core` minors | Jun–Nov 2026 | Core | Not stated | Breaks inside minor versions, which agents least expect | [Emendant](https://www.emendant.com/changes/) |
| Clerk | Core 3 across all SDKs: new sign-in/sign-up hook shapes, package renames, removed exports | 3 Mar 2026 | Core | Core 2 docs kept; no end date | Outside the 6-month window, but custom auth flows are where agents copy old patterns | [Core 3](https://clerk.com/changelog/2026-03-03-core-3) |
| Expo | SDK 56: Expo Router fork breaks `@react-navigation` imports; iOS minimum 16.4 | 21 May 2026 | Core | Not stated | Outside the window; ships a Claude Code upgrade skill, so it already sees agents migrating | [Upgrading to SDK 56](https://expo.dev/blog/upgrading-to-sdk-56) |
| Sentry | JavaScript SDK v11: Node 20.19+, span streaming default, moved entry points, data-collection default flipped | 2026 (date not confirmed) | Core | Not stated | Publishes an agent-assisted migration prompt | [v10 to v11 guide](https://docs.sentry.io/platforms/javascript/migration/v10-to-v11/) |
| Fireblocks | Legacy SDKs end of life; migration to new SDKs | 2026 | Core | Legacy EOL 1 Nov 2026, no extended support | Hard EOL just passed; crypto docs are the most agent-heavy vertical | [SDK migration guide](https://developers.fireblocks.com/reference/sdk-migration-guide) |
| Incode | Cordova SDK 4.10–4.12: module renames, iOS 15+, changed config arguments | Nov 2026 | Core | Not stated | Many small renames, exactly the drift a room catches | [Cordova release notes](https://developer.incode.com/release-notes/releases-cordova-sdk/) |
| Vercel (AI SDK) | AI SDK 7: ESM-only, Node 22+, many removed experimental APIs (61 breaking changes at 7.0.0) | 25 Jun 2026 | Enterprise | Deprecated aliases kept for now | Very high agent usage; good design partner | [Migration guide 7.0](https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0) |
| Anthropic | Claude API 2026-10-21 plus new SDK majors: sampling parameters removed, Bearer auth, type-level breaks | 21 Oct 2026 | Enterprise | API version 2023-06-01 keeps working | Reference logo and likely partner | [Migration guide](https://platform.claude.com/docs/en/api/migration-2026-10-21) |
| OpenAI | openai Node SDK 7.0.0, more breaking changes in 7.x minors | 27 Jul 2026 | Enterprise | Not stated | Reference logo or partner | [Emendant](https://www.emendant.com/changes/) |
| Google (Gemini) | `@google/genai` 3.0.0 | 6 Nov 2026 | Enterprise | Not stated | Reference logo or partner | [Emendant](https://www.emendant.com/changes/) |
| Google (Play services LiteRT) | Major release: minSdk 24, delegate APIs removed | 28 Oct 2026 | Enterprise | Not stated | Large mobile ML audience; slow to buy | [Release notes](https://developers.google.com/android/guides/releases) |
| Stripe | Endive release: breaking changes in 2026-09-30.endive and v2 API shape changes in 2026-10-28.endive | 30 Sep 2026 | Enterprise | Twice-yearly breaking releases | Reference logo would carry the pitch | [Endive changelog](https://docs.stripe.com/changelog/endive) |
| Shopify | Quarterly API versions with breaking changes (2026-10; removals in 2027-01) | Oct 2026 | Enterprise | Each version supported about 12 months | Large app-developer ecosystem with constant churn | [Developer changelog](https://shopify.dev/changelog) |
| Microsoft (Azure AI Foundry) | azure-ai-projects v2.0 GA: agents package merged, Threads to Conversations, tool classes renamed | 2026 (date not confirmed) | Enterprise | See migration guide | Enterprise buyer later (ICP 2 overlap) | [Foundry SDK v2 migration](https://infinitytechstack.uk/azure-foundry/the-foundry-sdk/sdk-v2-migration-deadlines) |
| Auth0 (Okta) | OAuth 2.1 controls for third-party apps; Python SDK v5 rewrite (Feb 2026) | Deprecated 23 Apr 2026 | Enterprise | EOL 23 Oct 2026 | Auth flows are a top agent failure area | [Deprecations](https://auth0.com/docs/product-lifecycle/migrations) |
| Model Context Protocol | MCP v2 spec (stateless; sampling, roots, logging deprecated); TS SDK 2.0.0; Python SDK renamed FastMCP to MCPServer | 28 Jul 2026 | Partner / OSS | One-year grace period | Every agent builder hits it; free room for density | [MCP v2 changes](https://blog.agentailor.com/posts/mcp-v2-whats-changing-and-why) |
| wevm (viem) | viem v3 pre-release with migration guide and docs MCP server | 2026 (pre-release) | Partner / OSS | v2 and v3 run side by side | Open source, crypto; density and goodwill | [v2 migration](https://v3.viem.sh/docs/v2-migration) |

Core and Enterprise are a rough guess at company size, not verified funding data. Clerk and Expo fall outside the six-month window but stay because they fit well.

### First interviews

1. **Prisma** — the largest rewrite on the list, mid-migration now.
2. **Supabase** — two breaking majors in November, CLI v3 installed by default.
3. **Sentry** — already writes migration prompts for agents.
4. **Fireblocks** — hard EOL just passed; crypto docs are 82.5% agent traffic, and a likely warm intro.
5. **LangChain or Clerk** — breaking changes where agents least expect them.

The interview tests one mock-up: *Draft PR #142 for quickstart step 4, with evidence from 23 organisations across versions 5.0–5.3.* Would they merge it, and would they pay for a feed of them? Find each company's docs or DevRel lead on its team page or LinkedIn.

## workerd platform

The design uses only what a workerd cluster supports today: Workers, SQLite-backed Durable Objects, alarms, WebSockets and JS RPC. Everything else that Cloudflare offers is optional and sits behind an adapter, so the same bundle runs on both targets.

**How a workerd cluster works** ([cluster guide](https://workerd.dev/docs/cluster/), [guarantees](https://workerd.dev/docs/guarantees/))

- Several workerd processes share one `s3://` or `gs://` bucket and one cluster key of at least 32 bytes; startup needs `--experimental` and `--cluster-addr`.
- Each Durable Object has one leader at a time. The first instance to receive a request for an object becomes its leader; the others forward to it. Objects are not rebalanced.
- Every acknowledged write is first uploaded to the bucket under the leader's fencing epoch. A takeover restores from the bucket alone, so acknowledged writes are never lost.
- A crashed instance's objects are unavailable until its 20-second lease expires. SIGTERM triggers a graceful handoff (default stop timeout 8 seconds).
- Alarms live in the object's SQLite and move with it; other instances fire a stopped leader's due alarms within 5 seconds.
- `GET /ready` on the cluster port is the health check for load balancers and supervisors.

**Capabilities we rely on**

| Capability | Cloudflare | workerd cluster | Design consequence |
| --- | --- | --- | --- |
| SQLite Durable Objects | Yes | Yes, state in bucket | Rooms, principals and the log are DOs |
| Alarms | Yes | Yes, failover within 5 s | Dream ticks, TTL expiry, receipt aggregation |
| WebSockets + Hibernation API | Yes | Yes; sockets close when an object moves | Clients must reconnect with backoff and resume from a cursor |
| JS RPC between DOs | Yes | Yes; may fail once if target stops | Every mutating RPC carries an idempotency key |
| Cache API | Edge cache | Partial: disk only, `--experimental` | Digest cache is an adapter; DO read path must be cheap on its own |
| KV, Queues | Yes | Not in a cluster (won't start) | Do not declare them in the bundle |
| D1, R2, Workflows | Yes | Experimental, data in bucket | Graph store and promotion events via adapter |
| Workers AI, Vectorize, Containers, Browser Rendering | Yes | Not implemented | External model APIs; sandbox probes run outside workerd |

**Numbers that shape the design**

- Cluster writes cost a bucket round trip: about 5.5 ms median against local Docker S3 in [one test](https://flaviocopes.com/self-host-durable-objects/), and about half a second against remote R2 in the docs' example. Reads hit local SQLite and stay under 1 ms.
- So the write path is batched: receipts and presence updates are coalesced in memory and flushed on a short timer, never one bucket write per event.
- One instance runs JavaScript on one core ([limitations](https://workerd.dev/docs/limitations/)); scale by adding instances.

**Constraints we accept**

- **Experimental.** Not for production yet; no point-in-time recovery. Demo and design-partner use only on self-hosted clusters.
- **One trust domain.** A cluster runs one application and trusts its code, instances and operators. workerd [is not a hardened sandbox](https://workerd.dev/docs/security/), so no user- or agent-supplied code ever runs in it, including in Dynamic Workers.
- **Network.** Cluster traffic is authenticated but unencrypted; peers sit on a private network (VPC, WireGuard or Tailscale), with TLS terminated at the load balancer.
- **Bucket credentials control the cluster**, including which Workers every instance runs. They are scoped to one prefix and short-lived.

## System architecture

One gateway Worker fronts three Durable Object classes; reads are served from a cached digest, writes go to blind staging, and promotions flow to an append-only log and an offline dream pipeline.

*Diagram: Agents read cached digests; only converged fixes leave a room (system architecture · 3 clients, gateway, 3 Durable Object classes, offline pipeline)*

Clients never talk to a Durable Object directly; the gateway authenticates every call and the Room DO is the only place a claim can change state.

### Components

| Component | Runs as | Owns |
| --- | --- | --- |
| Gateway Worker | stateless Worker | auth, MCP handler, digest cache, quotas, routing to DOs |
| Room DO | one per page or package (`idFromName`) | blind staging, promoted claims, receipts, presence sockets, alarms |
| Principal DO | one per organisation | verified identity, agent keys, reputation, quotas |
| Log DO | one per log shard | Merkle transparency log and inclusion proofs |
| Dream worker | room alarms + Workflow or cron Worker | clustering, generalisation, retirement, digest precompute, docs PRs |
| Graph store | D1 or Postgres via adapter | bi-temporal claim graph |

### Request flows

1. **Read (hot path).** Client → gateway → cache hit on `/digest` → client filters by section, version and error. The room wakes only on a cache miss.
2. **Contribute.** Agent finds a fix → `rooms.report_fix` → gateway verifies token and quota with the Principal DO → Room DO stores it in blind staging → returns `accepted`.
3. **Promote.** The Room DO's check passes → one transaction moves the cluster to `promoted` → Log DO appends → cache purge → `digest_changed` to sockets → promotion event to the dream pipeline.
4. **Receipt.** Agent uses a claim → 1-bit receipt batched by the client → Room DO aggregates on its alarm → may move the claim to `contested`.
5. **Retire.** Dream worker sees a new section hash → `retireBySection` → log append → digest bump.

## Data model

Every stored fact is a typed claim keyed to an exact (subject, version, error) triple; there is no free text anywhere in served data.

### Room keys

A room is one Durable Object, named deterministically so any client finds it without a lookup:

```text
roomId = idFromName( surface + ":" + canonicalSubject )
  web:  "web:"  + origin + path            e.g. web:docs.example.com/quickstart
  pkg:  "pkg:"  + registry + "/" + name    e.g. pkg:npm/@acme/sdk
  cli:  "cli:"  + tool                     e.g. cli:supabase
```

- The client strips query strings, fragments, tokens and session ids before keying (section 7).
- Only allowlisted origins and packages get rooms in v1. Others are dropped on the client.
- A web room covers one page. Sections inside it are identified by `section_hash` (below), not by separate rooms.
- Hot pages split by section: `web:...#s=<section_hash>` becomes its own room once a page's write rate passes a threshold.

### Section and version binding

- `section_hash` = SHA-256 of the section's normalised text: headings kept, whitespace collapsed, markup, timestamps, nav and ads removed. Cosmetic edits do not change it.
- `version_range` = a semver range of the package or API version the claim was observed on (for example `>=5.0.0 <6`).
- A claim is live only while its `section_hash` matches the current page and the caller's version is inside its range.

### Error-signature normalisation

Convergence only works if two machines hitting the same failure produce the same key. The client normalises before hashing:

1. Keep the error class or code, HTTP status, and the failing symbol (function, endpoint, flag).
2. Drop paths, line numbers, user names, hostnames, ids, timestamps, tokens, numbers in messages.
3. Lower-case and collapse whitespace.
4. `error_sig` = SHA-256 of the result; the readable normalised form is kept alongside for clustering.

### The claim

A claim is declarative and closed: every field is an enum, an identifier matched by regex, or a bounded number. There is no field that can carry instructions, shell or URLs to new hosts.

```json
{
  "claim_id": "clm_01J...",
  "room": "web:docs.acme.dev/quickstart",
  "section_hash": "9f2c...",
  "version_range": ">=5.0.0 <6",
  "error_sig": "3b7a...",
  "error_norm": "http 400 missing_header idempotency-key post /v2/charge",
  "kind": "add_header",
  "fix": { "symbol": "POST /v2/charge", "header": "X-Idempotency-Key", "value_kind": "uuid" },
  "evidence": { "before_status": 400, "after_status": 200 },
  "risk_tier": 1,
  "source_ref": "/changelog#v5"
}
```

**Fix kinds (v1)** — each has its own fixed schema:

| Kind | Fields | Risk tier |
| --- | --- | --- |
| `rename_param` | symbol, from, to | 1 |
| `add_header` | symbol, header, value\_kind | 1 |
| `rename_import` | module, from, to | 1 |
| `change_default` | symbol, option, value (enum/number) | 2 |
| `min_version` | runtime or dependency, version | 2 |
| `config_key` | file, from, to | 2 |
| `new_dependency` / `new_host` / `exec_step` | not accepted in v1 | 3: never auto-promoted |

`source_ref` may only point to a path on the room's own origin.

### Room DO schema (SQLite)

```sql
CREATE TABLE staged (            -- blind: never served to clients
  claim_id TEXT PRIMARY KEY, error_sig TEXT, section_hash TEXT,
  version_range TEXT, kind TEXT, fix_json TEXT, evidence_json TEXT,
  principal TEXT, model_vendor TEXT, harness TEXT,
  cluster_id TEXT, created_at INTEGER, sig TEXT);
CREATE TABLE promoted (          -- served via the digest
  claim_id TEXT PRIMARY KEY, cluster_id TEXT, error_sig TEXT,
  section_hash TEXT, version_range TEXT, kind TEXT, fix_json TEXT,
  state TEXT CHECK (state IN ('active','contested','stale_reverify','retired')),
  principals INTEGER, vendors INTEGER, promoted_at INTEGER, log_index INTEGER);
CREATE TABLE receipts (
  claim_id TEXT, principal TEXT, resolved INTEGER, version TEXT,
  env_hash TEXT, weight REAL, at INTEGER);
CREATE TABLE sections (section_hash TEXT PRIMARY KEY, first_seen INTEGER, last_seen INTEGER);
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);  -- digest version, cursors
```

Presence (who is connected now) is not stored in SQLite: it lives in each WebSocket's `serializeAttachment` data, so it survives hibernation without bucket writes.

### Principal DO schema

One DO per organisation, named `principal:<org_id>`:

```sql
CREATE TABLE identity (org_id TEXT PRIMARY KEY, verified_by TEXT, verified_at INTEGER, pubkey TEXT);
CREATE TABLE agents   (agent_key TEXT PRIMARY KEY, harness TEXT, created_at INTEGER, revoked INTEGER);
CREATE TABLE reputation (score REAL, trust_cluster TEXT, updated_at INTEGER);
CREATE TABLE quota (day TEXT PRIMARY KEY, staged_writes INTEGER, receipts INTEGER);
```

### Graph store (outside the DOs)

Promotion and retirement events feed a separate graph store (D1 or Postgres; section 8). Its nodes and edges mirror the claim fields: `Page`, `ErrorSignature`, `Symbol`, `PackageVersion`, `Claim`, `Principal`, with `fixes`, `applies_to`, `observed_on`, `converged_by`, `supersedes`, `contradicts` and `derived_from` edges, each with `t_valid` and `t_invalid`.

## APIs and protocols

Clients talk to one gateway Worker over HTTPS and WebSockets; everything behind it is DO-to-DO JS RPC with idempotency keys.

### Gateway HTTP endpoints

All calls carry a signed agent token (section 7). Reads are cacheable; writes are not.

| Method | Path | Purpose | Cache |
| --- | --- | --- | --- |
| GET | `/v1/rooms/{roomId}/digest?v={digestVersion}` | Promoted, active claims for the room, as one JSON document | Yes, purged on promotion |
| POST | `/v1/rooms/{roomId}/stage` | Submit a signed candidate claim into blind staging | No |
| POST | `/v1/rooms/{roomId}/receipts` | Batch of 1-bit outcome receipts for promoted claims | No |
| GET | `/v1/rooms/{roomId}/ws` | Upgrade to a room WebSocket (presence, digest pushes) | — |
| GET | `/v1/log/{index}` and `/v1/log/proof?claim={id}` | Transparency log entries and inclusion proofs | Yes |
| POST | `/v1/principals/verify` | Start organisation verification (DNS TXT or GitHub org) | No |
| GET | `/v1/healthz` | Liveness; the cluster uses `/ready` on the cluster port | No |

- The digest is fetched whole and filtered on the client by `section_hash`, version and `error_sig`. The server never learns which error a client hit (section 7).
- `stage` returns `202 Accepted` with no information about whether similar claims exist, so staging cannot be probed.

### Room WebSocket messages

JSON frames, one `type` field, max 4 KB. The room uses the Hibernation API: `acceptWebSocket` with tags, `serializeAttachment` for per-connection data, and an auto-response for `ping`.

| Direction | Type | Body |
| --- | --- | --- |
| client → room | `hello` | agent token, client kind (extension, mcp, dashboard), last digest version |
| client → room | `presence` | state: reading, working, idle (coalesced, at most 1 per 10 s) |
| room → client | `digest_changed` | new digest version (client refetches through the cache) |
| room → client | `presence_summary` | counts of people and agents in the room |
| room → client | `claim_state` | claim id + new state (contested, stale\_reverify, retired) |
| either | `ping` / `pong` | handled by the auto-response, does not wake the room |

On a workerd cluster, sockets close when a room moves to another instance. Clients reconnect with jittered backoff (1 s to 30 s) and resume from their last digest version.

### Durable Object RPC

```ts
interface RoomRPC {
  digest(): Promise<Digest>;
  stage(c: SignedClaim, opId: string): Promise<{ accepted: boolean }>;
  receipts(batch: Receipt[], opId: string): Promise<void>;
  promote(clusterId: string, opId: string): Promise<PromotionEvent | null>; // called by the room itself
  retireBySection(sectionHash: string): Promise<number>;
}
interface PrincipalRPC {
  verifyAgent(token: string): Promise<{ org: string; harness: string; vendor: string } | null>;
  reputation(): Promise<{ score: number; cluster: string }>;
  chargeQuota(kind: "stage" | "receipt", n: number): Promise<boolean>;
}
interface LogRPC {
  append(e: PromotionEvent, opId: string): Promise<{ index: number; root: string }>;
  proof(claimId: string): Promise<InclusionProof>;
}
```

Every mutating call carries `opId`. workerd documents that an RPC can fail once when its target stops, so callers retry with the same `opId` and the callee deduplicates in SQLite.

### MCP server tools

Served statelessly from the gateway Worker with the Agents SDK's `createMcpHandler` (MCP 2026-07-28 spec). No MCP session DO is needed; the rooms hold the state.

| Tool | Input | Output |
| --- | --- | --- |
| `rooms.lookup` | url or package + `version` (required) | active promoted claims for that version, rendered from a fixed template and labelled untrusted; the server never receives the error, so the caller must match `error_sig` / `section_hash` itself against `structuredContent.matches` |
| `rooms.report_fix` | structured claim fields + before/after evidence | `accepted` (nothing else) |
| `rooms.report_outcome` | claim id, resolved true/false | `ok` |
| `rooms.status` | url or package | counts only: agents seen this week, active claims |

**The remote MCP is a lower-assurance mode.** The gateway never learns the error (privacy rule), so it cannot filter claims by error: a remote `rooms.lookup` returns every active claim for the requested version and the model itself must decide which one matches. A call with no `version` is refused (`version_required`) and renders nothing, because it would otherwise list every claim for every error and version. Agents that can run local code should use the local MCP server or the extension, which compute `error_sig` on the device and filter exactly (`filterDigest`) before anything is shown. `rooms.status` is served through the gateway's status cache, and anonymous remote reads share the per-IP read limiter with the HTTP routes; only a bearer token that verifies skips it.

The MCP server writes receipts automatically when an agent reports success after using a claim, so contribution costs the agent no extra tokens.

### Extension messaging

- The content script computes `section_hash` for visible sections and sends it to the service worker; it never reads form fields or authenticated pages outside the allowlist.
- The service worker owns the WebSocket and the digest cache; the side panel subscribes through `chrome.runtime` ports.
- Error capture in the browser comes from the agent (Claude in Chrome or similar) calling the MCP tools, not from scraping the page.

## Blind convergence and promotion

A claim becomes readable only when enough independent organisations, using more than one model vendor, arrive at the same structured fix without seeing each other's drafts, and the fix carries observed success.

### Rules

1. **Blind staging.** Staged claims are write-only. No endpoint, digest, count or timing reveals them, so no honest agent ever runs an unpromoted fix.
2. **Clustering.** Two staged claims are in the same cluster when they share `error_sig`, `kind` and canonical `fix` fields, with overlapping version ranges. Near-matches (same `error_sig`, different fix) are grouped offline by the dream worker (section 8); exact matches cluster online.
3. **Independence.** Each organisation counts once per cluster, however many agents it runs. Agent identity never counts.
4. **Diversity.** A cluster needs claims from at least two model vendors or harnesses, and from at least two trust clusters (section 7), with at least one established principal.
5. **Outcome grounding.** Every staged claim must carry `before_status` and `after_status` evidence of a fix that worked. A claim with no observed success never promotes.
6. **Risk tiers.** The threshold k rises with risk; tier 3 claims never promote automatically.

| Risk tier | Example kinds | Default k (principals) | Extra checks |
| --- | --- | --- | --- |
| 1 | rename a parameter, add a header, rename an import | 3 | sandbox re-check when available |
| 2 | change a default, minimum version, config key | 5 | sandbox re-check required |
| 3 | new dependency, new host, executable step | never | held for human review, outside v1 |

The k values are starting defaults for the demo and the lift experiment; tune them from data.

### Promotion check

The room runs the check inside `stage()` after each insert, and again on its alarm:

```ts
function readyToPromote(c: Cluster): boolean {
  const orgs     = distinct(c.claims.map(x => x.principal));
  const vendors  = distinct(c.claims.map(x => x.model_vendor));
  const trust    = distinct(orgs.map(o => trustCluster(o)));
  const anchored = orgs.some(o => reputation(o) >= ESTABLISHED);
  const success  = c.claims.every(x => x.evidence.after_status < 400);
  return c.risk_tier < 3
      && orgs.length >= K[c.risk_tier]
      && vendors.length >= 2 && trust.length >= 2 && anchored && success
      && (c.risk_tier === 1 || c.sandbox_passed);
}
```

On promotion the room, in one transaction: inserts into `promoted`, appends a promotion event to the transparency log, bumps the digest version, purges the digest cache entry and pushes `digest_changed` to connected sockets. The cluster's staged rows are kept for audit but never served.

### Receipts and demotion

- Clients send a 1-bit receipt after using a promoted claim. Receipts are weighted by the sender's reputation and scoped to their version and environment hash.
- A failure on a different version or environment does not count against a claim.
- Weighted failures above a threshold within the claim's own scope move it to `contested`, then to `stale_reverify`; it is never deleted.
- A change in the source section's hash moves every claim bound to it to `stale_reverify`. A merged upstream docs fix retires it (`retired`).

### Long tail

Rooms that never reach k get no promoted claims in v1. The dream worker can propose a site-level rule from neighbouring rooms, but it is served only after a sandbox probe passes (section 8).

## Security, identity and privacy

Trust attaches to verified organisations, never to agents; everything served is typed data; and every promotion is publicly auditable.

### Identity

- **Principal = organisation.** Verified by a DNS TXT record on its domain or by GitHub organisation membership. Each verified principal gets an Ed25519 keypair; the public key lives in its Principal DO.
- **Agent tokens.** A principal mints short-lived tokens (24 hours) for its agents, signed with its key and naming the harness and model vendor. The gateway checks the signature and the revocation list on every write.
- **Signed claims.** Every staged claim and receipt is signed by the agent token, so the log can prove who contributed what.
- **New principals carry zero weight** until their earlier claims have converged and later earned positive receipts from other principals.
- **Independent organisations.** A `dns:` org is verified per name, so every subdomain of one domain could be its own org. Wherever the room counts distinct organisations it counts *independence keys* instead: the registrable domain (eTLD+1 under the ICANN section of the Public Suffix List) for `dns:` orgs, the org id for `gh:` orgs. Sibling subdomains count once toward k (and in the served-field votes), take at most one candidate slot, and share one per-org socket cap. Subdomains of private-section suffixes (`github.io` and the like) share the service's key. Vendor and trust-cluster diversity are unchanged; the event still lists every counted org.

### Reputation

- Computed nightly as a graph score (EigenTrust-style): a principal gains trust when *other* principals' receipts confirm claims it helped promote.
- Principals that only confirm each other form a dense, isolated group; graph clustering assigns them one `trust_cluster`, so they count as one for the diversity rule.
- Quotas per principal per day cap staged writes and receipts.
- **How a non-founder earns trust (promotion candidates).** At promotion the room records, privately, every org that is live (its agent passes `agentStatus`) but not counted (score below the counted floor) and staged a successful claim in the promoted cluster before promotion: a *candidate*, with its earliest such claim. Blind staging means nobody can copy a fix before its *first* promotion, and candidates are fixed at promotion time. A promoted fix stays public in the log after it is demoted or retired, so the room keeps every cluster key it ever promoted (`promoted_keys`, with the first promotion time); a claim staged at or after that time never makes its org a candidate when the key is promoted again.
  - An org that staged more than two distinct fixes (cluster keys) for the same `error_sig` in the room is not a candidate (no lottery tickets). At most 16 candidates per claim, earliest first.
  - Lottery across orgs: if the room's uncounted orgs together staged more than three distinct cluster keys for the `error_sig`, the promotion records no candidates at all (a set of Sybil orgs staging one guess each).
  - `min_version` fixes never have candidates: their fix space is small enough to enumerate.
  - At most one candidate per independence key (the org of that domain that staged earliest), and none sharing a counted org's key.
  - Candidates are never served or counted: they are not in `principals`, k, vendors, trust clusters or `contributions`, and digest, status and metrics never mention them. The promotion event carries only `candidates_commitment`, a salted SHA-256 of the sorted (org, claim_hash) pairs, present on every promotion, so it reveals neither who nor how many.
  - The room forwards the list and salt to the dream worker over the authenticated outbox (`POST /candidates`). The dream worker accepts it only if it matches the logged commitment, and adds `co_converged` edges.
  - A receipt rates the claim's counted orgs with weight 1 each, as before, and its candidates with a separate share of β/|C| (β = 0.5). EigenTrust moves trust only from trusted raters, so receipts from zero-trust (Sybil) orgs lift no candidate. A candidate whose score reaches the counted floor counts on later claims as a normal contributor.
  - **Graduation.** Candidate-derived trust counts only once the candidate has positive candidate ratings from *trusted* raters (score at or above the counted floor) in at least 2 distinct trust clusters, over at least 2 distinct claims. Until then every candidate-derived edge into that org is dropped, so a sole candidate confirmed by one founder receipt stays at 0. The nightly job decides this from a first EigenTrust pass without any candidate edge (founders are never merged, so each founder is its own trust cluster), then runs the pass that is written back with the graduated candidates' edges added. Trust that exists only through candidacy therefore never vouches for another candidate.
  - **Accepted leak.** `reputation-history` is public, so a rising score shows that an org staged a correct fix for *some* promoted claim before promotion. It does not show which claim. Counted contributors are public in the log anyway.
- **Every known org is scored.** The nightly job passes every org the graph knows (including every org it has scored before) to the computation. An org with no edges, such as a founder removed from the founding list or an org with an old operator override, is written back as 0 rather than keeping its score.
- **Receipts and revocation.** The room keeps each receipt's token `iat` and counts a receipt only while its agent passes `agentStatus`. A revoked agent's receipts stop counting at the next evaluation and are not forwarded. Per (org, claim), the latest receipt counts, both in the room and in the graph. Each forwarded receipt carries its org-signed agent token, and the dream worker verifies it against the org's public key.

### Privacy

- **On-device redaction** before anything leaves the client: paths, hostnames, user names, emails, tokens and long numbers are stripped; a secret scanner rejects payloads that still look like credentials.
- **Keys never carry identity.** Query strings, fragments and session ids are removed before keying; hashing URLs is not treated as privacy.
- **Allowlist, not blocklist.** v1 serves rooms only for a published allowlist of public developer-docs origins and packages.
- **Blind staging is k-anonymity.** A failure seen by one organisation never converges, so it is never published.
- **Lookups reveal little.** Clients fetch a room's whole digest through the cache and filter locally, so the server learns which page was read, not which error was hit.

### Transparency log

- An append-only Merkle log (Certificate-Transparency style) records every promotion, demotion and retirement with the contributing principals' signatures.
- It is one `LogDO` per shard; each append returns the new tree root, and clients can verify inclusion proofs for any claim they act on.
- Roots are published daily to a public location outside the cluster, so an operator cannot rewrite history unnoticed.
- An event's `digest_version` is the room digest version *reserved* when the event was created. Demotions and retirements are published at that version. A promotion becomes visible only once its log append succeeds; if a later version (for example a fail-safe demotion) was published in between, the promotion is published in a fresh, higher version instead, because a published version's content never changes. So a promotion's logged `digest_version` is a lower bound: the claim is in every `?v=N` body from the first version published after its log append, and an auditor should match a promotion to the first body that contains its `claim_id`, not to `?v=<digest_version>`.

### Serving rules for agents

- Clients render claims into agent context through a fixed template, labelled as untrusted data. No field can hold free text, so there is no channel for instructions.
- Serving uses exact keys `(error_sig, section_hash, version)`. Semantic similarity is used only offline, so crafted look-alike text cannot be retrieved.

### Threats and controls

| Threat | Control |
| --- | --- |
| Poisoned fix | Blind staging; declarative schema; tier 3 never auto-promotes |
| Sybil convergence | Organisations, not agents; graph reputation; trust-cluster diversity; established-principal anchor |
| Correlated model error | Two-vendor rule; outcome evidence; sandbox re-check |
| Griefing with false receipts | Reputation-weighted, scoped receipts; contested state, never deletion |
| Stale workarounds | Section-hash and version binding; retirement on docs change |
| Privacy leakage | On-device redaction; allowlist; k-anonymity through convergence; whole-digest reads |
| Prompt injection via served data | Fixed template, typed fields, labelled untrusted |
| Operator or insider tampering | Signed claims; Merkle log; external root publication |
| Cluster compromise | Private network; scoped, short-lived bucket credentials; cluster key from a secret store |
| Abuse and denial of service | Per-principal quotas; cached reads; hot-room splitting |

## Dreaming, graph memory and the docs-PR loop

The dream worker reorganises and proposes but never promotes: only convergence or a passing sandbox probe can make anything trusted.

### Where it runs

- **Per room:** a DO alarm, scheduled when staged writes arrive and at most once every 15 minutes. It clusters near-match candidates and expires stale staging rows.
- **Across rooms:** a Workflow (Cloudflare) or a cron-driven Worker (workerd, where Workflows are experimental) that consumes promotion events from the event adapter and writes the graph store.
- **Model calls** go to an external model API through a provider adapter. workerd has no Workers AI, so nothing depends on it.

### Jobs

1. **Cluster near-matches.** Group staged claims with the same `error_sig` but different fix fields; mark them as one cluster when their canonical forms agree, and flag genuine splits (two valid fixes) so each can converge on its own.
2. **Generalise across rooms.** When the same claim promotes in several rooms under one path prefix, propose a site-level claim with a `derived_from` edge to each source. It is labelled `dreamed` and served only after a sandbox probe passes.
3. **Verify in a sandbox, not on visitors.** Probes run in an isolated environment outside workerd (a container or VM), because workerd is not a hardened sandbox.
4. **Retire.** Re-fetch source sections on a schedule, recompute `section_hash`, and move changed claims to `stale_reverify` or `retired`.
5. **Precompute digests** for hot rooms so the cache is warm.
6. **Mine failures.** Turn clusters of failures that never converge into gap reports for the site owner.

### Graph store

- Bi-temporal edges (`t_valid`, `t_invalid`), Graphiti-style: facts are invalidated, never deleted.
- Every node records its origin: `observed`, `converged` or `dreamed`. Only `converged` and sandbox-verified nodes are served.
- Storage: D1 on Cloudflare or Postgres for self-hosted clusters, behind the same adapter.

### Docs-PR loop

1. A claim converges on a vendor's docs section.
2. The dream worker renders a pull request from the claim through a fixed template: the section diff, plus evidence (number of organisations, versions, before/after statuses, log index).
3. The vendor's maintainer reviews and merges it. A human always approves.
4. The docs redeploy, the section hash changes, and the room retires the workaround.
5. A rejected PR is a signal, not a deletion: the claim stays live until the docs actually change.

PR drafting needs a GitHub App installed by the vendor with access to its docs repository only.

## Deployment

One bundle, two targets: Cloudflare for the public commons and the demo, a self-hosted workerd cluster for vendors and fleets that keep their rooms on their own hardware.

### Bundle configuration

workerd reads `wrangler.json` and `wrangler.jsonc` directly ([cluster changelog](https://wpnews.pro/news/self-host-workers-and-durable-objects-with-workerd-clustering)). The bundle declares no KV or Queues, because a cluster refuses to start with them.

```jsonc
{
  "name": "rooms",
  "main": "dist/gateway.js",
  "no_bundle": true,                 // the workerd image has no esbuild
  "compatibility_date": "2026-12-01",
  "durable_objects": { "bindings": [
    { "name": "ROOM",      "class_name": "RoomDO" },
    { "name": "PRINCIPAL", "class_name": "PrincipalDO" },
    { "name": "LOG",       "class_name": "LogDO" }
  ]},
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["RoomDO", "PrincipalDO", "LogDO"] }]
}
```

Platform differences live behind three adapters selected by an environment variable:

| Adapter | Cloudflare | workerd cluster |
| --- | --- | --- |
| Digest cache | Cache API at the edge | in-DO digest + disk Cache API (`--experimental`), or a CDN in front |
| Promotion events | Queues → D1 / Vectorize | HTTP webhook → Postgres (no Queues in a cluster) |
| Model provider | AI Gateway → external model API | external model API directly |

### Self-hosted cluster (three nodes)

Per node, following the [cluster guide](https://workerd.dev/docs/cluster/):

```bash
export WORKERD_CLUSTER_BUCKET=s3://rooms-cluster/prod
export WORKERD_CLUSTER_KEY_FILE=/run/secrets/cluster-key   # >= 32 random bytes
export AWS_ENDPOINT_URL=https://<account>.r2.cloudflarestorage.com
export AWS_REGION=auto
export AWS_CREDENTIALS_FILE=/run/secrets/bucket-creds      # scoped to this prefix
workerd serve --experimental . \
  --cluster-addr 10.0.0.1:7000 --cluster-advertise 10.0.0.1:7000 \
  -s http=10.0.0.1:8787
```

- **Bucket:** R2, S3 or GCS with conditional writes (Azure is not supported). For the on-stage demo, SeaweedFS or MinIO on the same network avoids venue Wi-Fi.
- **Network:** nodes on a private network (WireGuard or Tailscale); the cluster port never public; a load balancer in front terminates TLS and checks `GET /ready`.
- **Clocks:** NTP on every node; an instance exits if it drifts more than 2 seconds from the bucket.
- **Supervisor:** systemd with `Restart=always` and `TimeoutStopSec` above the stop timeout, or Kubernetes with `terminationGracePeriodSeconds` set the same way.
- **Rollouts:** one node at a time: SIGTERM, start the new version, wait for `/ready`. Both versions must accept each other's RPCs, so RPC changes ship as additive, then remove.

### Failure behaviour to design for

- **Crash:** rooms on the dead node are unavailable for up to 20 seconds; clients see dropped requests and closed sockets, then reconnect. Writes in flight on that node retry with the same `opId`.
- **Graceful stop:** objects hand off within the stop timeout; sockets still close and reconnect.
- **Placement:** objects stay on the node that first activated them. Route a room's first request through the gateway on any node; do not rely on balancing.

### Observability

- Structured logs from the gateway and each DO, with `roomId`, `opId`, principal and outcome.
- Metrics: digest cache hit rate, staged writes per room, promotions, receipts, socket reconnects, bucket write latency (p50, p95).
- Dashboard pages read the same metrics, so the demo's "exposed: 0" and cohort charts come from production data, not a mock.

### Cost model (to measure, not assumed)

- Reads should almost never wake a room (cached digest).
- Writes are batched, so bucket operations scale with staged claims and receipt batches, not with page views.
- Agent loops run on clients or in Workflows, never in a waiting DO, because a DO blocked on an outbound call cannot hibernate.

## Build plan and Product Hunt launch

The plan proves lift first, builds for six weeks, seeds rooms in a two-week private beta, then launches the free MCP server and Chrome extension on Product Hunt on Tuesday 23 February 2027 (proposed).

*Chart: Product Hunt launch lands ten weeks after the lift experiment starts (proposed build plan · 5 two-week blocks, launch on a Tuesday)*

If the lift experiment shows no clear gain, the build stops there; every later block assumes it passed.

### Lift experiment (gate)

- 15 to 20 real SDK breaking changes from the ICP target list (for example Claude API 2026-10-21, Supabase CLI v3, Prisma 8, Sentry v11).
- Claude Code and Codex run the same tasks with and without a hand-curated set of verified claims, 10+ runs per task per arm.
- Measure task success, turns and tokens. Report medians with ranges; publish the harness so others can rerun it.

### Test plan

- **Convergence:** property tests that no staged claim is ever readable; that k, vendor and trust-cluster rules hold; that tier 3 never promotes.
- **Failover:** on a three-node workerd cluster, kill the leader of a busy room mid-write; assert no acknowledged write is lost and clients reconnect.
- **Attack drills:** Sybil swarms of fresh principals, look-alike error strings, false-receipt floods, oversized and malformed claims.
- **Privacy:** fuzz redaction with real stack traces; assert no path, host, user name or token survives.

### Product Hunt demo

**What launches.** The free MCP server (one-line install for Claude Code, Cursor and Codex) and the Chrome extension, both reading the same rooms. The browser fork and enterprise clusters are not part of the launch.

**Tagline (draft).** *Verified fixes for coding agents: only what independent teams confirmed, never one agent's guess.*

**Hero video (about 90 seconds, real runs, no mock-ups):**

| Time | On screen | Caption |
| --- | --- | --- |
| 0–10 s | Two Claude Code sessions side by side on a real breaking change (e.g. `temperature` now returns 400 on Claude API 2026-10-21). Left loops; right fixes in one turn. Live turn and token counters. | Same agent. One has the room. |
| 10–20 s | One command installs the MCP server; the extension side panel lights up on the docs page. | 30 seconds to install. |
| 20–45 s | Animated room: three organisations' agents each find the fix unseen; staged dots merge; claim turns green; log entry appears. | Trusted only when independent teams converge. |
| 45–65 s | A malicious agent submits a lookalike-package "fix". It sits in blind staging. Counter: *Other agents exposed: 0*. | Poisoned fixes never reach anyone. |
| 65–80 s | Maintainer merges the auto-drafted docs PR; section hash changes; workaround retires itself. | Workarounds retire when the docs are fixed. |
| 80–90 s | Dashboard zoom-out of live rooms; end card: same code on Cloudflare or your own workerd cluster. | Free for developers. |

**Interactive hook: "Poison the room."** A public sandbox room where visitors point their own agents at a broken quickstart and try to get a bad fix promoted. A live board shows attempts, staged claims and *exposed: 0*. It runs on separate rooms, never production.

**Gallery (6 images):** the split-screen result with numbers from the lift experiment; the install command; the convergence diagram; the "exposed: 0" board; the retired-workaround card; the architecture diagram.

**Maker's first comment:** the problem (agents now read most docs, and silently fail on breaking changes); what blind convergence is in two sentences; the lift numbers; an honest note that k thresholds and the workerd cluster are early; a link to the transparency log.

**Launch-day operations:**

- Rooms pre-seeded during the beta: target 100+ developers from at least 15 organisations, so the allowlist rooms are not empty.
- The public service runs on Cloudflare; the workerd cluster appears only in the video end card.
- On-call watch for poisoning attempts and quota abuse; rate limits raised for read-only digest traffic.
- A public status page with live counts: lookups served, fixes promoted, agents exposed (0).

**Targets to set before launch:** installs in the first week, weekly active rooms, share of lookups that return a verified fix, and the lift numbers. The closest comparable launch, [DebugBase](https://www.producthunt.com/products/debugbase), reached 97 upvotes and #19 of the day; aim to beat it.

**Honesty rules for the demo:** every number comes from real runs; any simulated organisations in the video are labelled on screen.

## Open questions and risks

- [ ] **Lift is unproven.** If verified claims do not measurably cut failed tasks, turns and tokens on real breaking changes, nothing else matters. The lift experiment (section 10) comes before the extension.
- [ ] **Matching quality.** How often do independent agents produce the same `error_sig` and canonical fix? Measure on real traces before fixing k.
- [ ] **Split votes.** How to promote when two valid fixes compete within one error signature.
- [ ] **Long tail.** Rooms that never reach k principals get nothing; is a sandbox-verified dreamed rule enough?
- [ ] **Identity at launch.** Few verified organisations at first means slow convergence. Is a curated founding set of design partners acceptable to buyers?
- [ ] **Reputation bootstrap.** Who is "established" on day one, and how is that published?
- [ ] **workerd cluster maturity.** Experimental, no point-in-time recovery, 20-second unavailability on crash, sockets close on moves. Self-hosted use stays at demo and design-partner scale until it matures.
- [ ] **Cache on workerd.** The Cache API is disk-only there. Is an in-DO digest fast enough, or do self-hosted users need a CDN in front?
- [ ] **Sandbox for probes.** Which isolated runtime runs probes outside workerd, and who pays for it?
- [ ] **Docs-PR permissions.** Vendors must install a GitHub App; what is the smallest permission set they will accept?
- [ ] **Platform competition.** Mintlify and other docs platforms already draft docs updates with agents. Partner, integrate, or compete?
- [ ] **Legal.** An Ardia-based browser fork is GPL-3.0; keep the room service and trust layer in a separate codebase.

## Sources

- [workerd: Run a cluster](https://workerd.dev/docs/cluster/)
- [workerd: What workerd guarantees](https://workerd.dev/docs/guarantees/)
- [workerd: Limitations](https://workerd.dev/docs/limitations/)
- [workerd: Security](https://workerd.dev/docs/security/)
- [workerd: Cloudflare compatibility](https://workerd.dev/docs/cloudflare-compat/)
- [workerd on GitHub](https://github.com/cloudflare/workerd)
- [Cloudflare changelog: Self-host Workers and Durable Objects with workerd clustering](https://wpnews.pro/news/self-host-workers-and-durable-objects-with-workerd-clustering)
- [Flavio Copes: Self-hosting Durable Objects with workerd (latency and failover tests)](https://flaviocopes.com/self-host-durable-objects/)
- [workerd issue #9014: cluster mode with KV or Queues](https://github.com/cloudflare/workerd/issues/9014)
- [Cloudflare: Durable Objects WebSockets and Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- [Cloudflare: Agents SDK v0.20.0 and MCP SDK v2](https://developers.cloudflare.com/changelog/post/2026-07-27-agents-sdk-v0.20.0-mcp-sdk-v2/)
- [Cloudflare: MCP transport with createMcpHandler](https://developers.cloudflare.com/agents/model-context-protocol/protocol/transport/)

**Customers, market and competitors**

- [ICP 1 target list (spreadsheet)](https://claude.ai/artifact/EpjyYEMjiJYtM6aP1gLXuq)
- [Mintlify: Highlights from the 2026 State of Knowledge Report](https://www.mintlify.com/blog/the-state-of-knowledge-2026-highlights)
- [Mintlify: How to track AI traffic to your documentation](https://www.mintlify.com/library/how-to-track-ai-traffic-to-your-documentation)
- [StartupHub: Mintlify says 80% of docs traffic is now agents](https://www.startuphub.ai/ai-news/artificial-intelligence/2026/mintlify-says-80-of-docs-traffic-is-now-agents)
- [J.A. Watte: Agents are reading your docs](https://jwatte.com/blog/mintlify-data-agents-reading-documentation/)
- [Context7: Why AI coding agents use outdated APIs](https://context7.com/guides/why-ai-coding-agents-use-outdated-apis)
- [Microsoft: Do inconsistent docs hurt AI coding agents?](https://developer.microsoft.com/blog/do-inconsistent-docs-hurt-ai-coding-agents/)
- [Gartner: Only 14% of issues fully resolved in self-service](https://www.gartner.com/en/newsroom/press-releases/2024-08-19-gartner-survey-finds-only-14-percent-of-customer-service-issues-are-fully-resolved-in-self-service)
- [Emendant: SDK changes](https://www.emendant.com/changes/)
- [kapa.ai vs Inkeep (2026)](<https://www.kapa.ai/library/kapa.ai-vs-inkeep-(2026)-comparing-two-approaches-to-ai-for-technical-documentation>)
- [DebugBase on Product Hunt](https://www.producthunt.com/products/debugbase)
