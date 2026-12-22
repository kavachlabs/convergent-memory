# Build plan — Convergent Memory v1

Spec: `docs/SPEC.md` (section numbers below refer to it). Repo root: `/Users/koustav/code/convergent-memory`.
pnpm workspace, TypeScript strict, ESM, vitest. No KV / Queues anywhere (cluster refuses to start).

## Layout and ownership

Each task owns only its directories. Do NOT edit files owned by another task.
If you need a change in a shared file, describe it in your final report instead.
Root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `wrangler.jsonc` are owned by T0.
Do not run `pnpm add` at the root during phase 1; inside your own package, add deps with
`pnpm --filter <your-pkg> add <dep>` only if truly needed and list them in your report.

| Path | Package | Owner |
| --- | --- | --- |
| `packages/shared` | `@cm/shared` — types, claim schemas + validators, room keys, constants, RPC interfaces, WS message types, opId helpers | T0 |
| `packages/client-core` | `@cm/client-core` — error-sig normalisation, section_hash, URL keying/stripping, redaction + secret scanner, allowlist, digest filtering, fixed claim template renderer | T1 |
| `packages/server/src/room` | Room DO | T2 |
| `packages/server/src/principal` + `packages/server/src/crypto` | Principal DO, Ed25519 tokens, signatures, quotas, reputation | T3 |
| `packages/server/src/log` | Log DO, Merkle tree, inclusion proofs | T4 |
| `packages/server/src/gateway` + `packages/server/src/adapters` | Gateway Worker, HTTP routes, MCP handler, cache/events/model adapters | T5 |
| `packages/dream` | Dream worker, graph store adapter, docs-PR template | T6 |
| `packages/extension` | Chrome MV3 extension (service worker, content script, side panel) | T7 |
| `packages/dashboard` + `packages/demo-site` | Operator dashboard; two-page demo docs site with a breaking change | T8 |
| `deploy/` | workerd 3-node cluster: compose (MinIO), scripts, systemd units, README | T9 |
| `packages/server/test/integration` | Convergence property tests, attack drills, failover script, privacy fuzz | T10 |

`packages/server/src/index.ts` (exports the gateway default + DO classes) is owned by T0; T0 creates stub
DO classes in each owner's folder that the owner then replaces.

## Phases

- Phase 0 (sequential): T0 foundation.
- Phase 1 (parallel): T1–T9.
- Phase 2: T10 integration + wiring fixes; then Fable review; fixes from the review.

## Rules every task follows

- Claims are closed: every field enum / regex identifier / bounded number. No free text served (section 4).
- Every mutating RPC carries `opId`; callee dedupes in SQLite (section 5).
- Staged claims are never readable by any path (section 6, rule 1).
- Write tests next to your code (`*.test.ts`) and make `pnpm --filter <pkg> test` and `pnpm -r typecheck` pass for your package.
- End your report with: files created, what is stubbed or deferred, any change you need in a file you don't own.

## Decisions after T0 (binding for phase 1)

- `wrangler.jsonc` lives at `packages/server/wrangler.jsonc`. Test plugin is `@cloudflare/vitest-plugin` (vitest 5): `env`/`exports` from `cloudflare:workers`, `runInDurableObject` etc. from `cloudflare:test`.
- **Signing lives on the client.** Claims and receipts are signed with the agent's Ed25519 key, after on-device normalisation and redaction. So the "one-line install" for coding agents is a local stdio MCP server, `packages/mcp-local` (`@cm/mcp-local`, owner T11), that uses `@cm/client-core` to normalise/redact/sign and calls the gateway HTTP API.
- The gateway's remote MCP handler (`createMcpHandler`, T5) serves `rooms.lookup` and `rooms.status` unauthenticated-read, and accepts `rooms.report_fix` / `rooms.report_outcome` only as already-signed payloads (`{claim, sig}` / signed receipts) with the agent token as bearer. It never signs on anyone's behalf and never receives raw error text.
- Room DO reads its roomId from `ctx.id.name`; if unavailable on workerd, gateway passes it via a header-like RPC arg — T2 decides and documents.
- Preinstalled: `agents`, `@modelcontextprotocol/sdk` in @cm/server; `@modelcontextprotocol/sdk`, `tsx`, `@types/node` in @cm/mcp-local; `@types/chrome` in @cm/extension.
- **Phase-1 agents do not commit and do not run `pnpm add`/`pnpm install`.** Need a dependency? Report it. The coordinator commits.

| `packages/mcp-local` | `@cm/mcp-local` — local stdio MCP server (lookup, report_fix, report_outcome, status), key storage, auto-receipts | T11 |

## User decisions (2026-12-15)

- **Org-held keys.** Each organisation generates and holds its own Ed25519 key. The Principal DO stores only the public key (spec section 7: "the public key lives in its Principal DO") and never a private key. Orgs mint agent tokens locally (CLI in mcp-local or a small `rooms-org` tool). Server-side `mintAgentToken` and the stored `privkey` column go away. Verification (DNS TXT / GitHub) binds the submitted public key to the org: the challenge value commits to the key. Revocation stays server-side (org signs a revocation request, or admin route). Key rotation: org registers a new pubkey via a fresh verification, old tokens die at expiry.
- **Digest reads stay public** (no token), so cache hits never wake a DO. Writes, receipts, WS tickets require tokens.

## Fix round 1 (after docs/REVIEW.md)

Shared contracts were fixed by the coordinator before dispatch (`shared/src/events.ts`, `shared/src/rpc.ts`):
`Contribution.claim_hash`, signed `TreeHead` (`log_key`, `sig`), `ConsistencyProof`, `ForwardedReceipt` / `ReceiptBatch`,
`PrincipalRPC.startVerification(method, orgPubkey, opId)`, and `mintAgentToken` / `MintTokenRequest` removed.
Agents may add to `shared` only inside the files listed for their lane. Ask the coordinator for anything else.

| Lane | Model | Owns | Findings |
|---|---|---|---|
| F1 identity | opus | server/src/principal, server/src/crypto, gateway/admin.ts, new gateway/principals.ts, shared/src/sign.ts, shared/src/identity.ts, packages/mcp-local, server/test/principal | org-held keys (PLAN decision), H5 onboarding, M5 keys, M7, L4, L5, L7, dead crypto code |
| F2 room | opus | server/src/room, shared/src/validate.ts, shared/src/claim.ts, server/test/room | H1, H2, H3, H4, H6, M1, M4 (migrate), M5 (store signed bytes + claim_hash), M8 (room side), M10 (room side), L1, L2, L3, L6, L8, L9, receipts forwarding call |
| F3 log/dream/deploy | opus | server/src/log, server/src/adapters/events.ts, packages/dream, deploy/, shared/src/merkle.ts, server/test/log | C1, H5 (founders always, receipt ingestion), M5 (signed heads, consistency proofs, publish), M6, M9, M10 (dream side), L10, L11 |
| F4 gateway/client | sonnet | gateway (except admin.ts and principals.ts), server/src/adapters/cache.ts, packages/client-core, packages/extension, packages/dashboard | M2, M3, M4 (allowlist, caching, rate limits), M8 (cache headers), M11, L15 (mcp.ts) |

Cross-lane rules:
- `gateway/index.ts` belongs to F4. F1 adds its routes in `gateway/principals.ts` and changes only the single dispatch line(s) for `/v1/principals/*` in index.ts.
- `emitEvent` (F3) throws after the final failed attempt. F2's pending pipeline must leave the row unemitted and retry.
- F3 adds `emitReceipts(env, batch: ReceiptBatch)` in adapters/events.ts with the same retry/throw contract. F2 calls it from the receipt flush.
- `server/test/integration` is shared: each lane updates only the tests its change breaks. The coordinator reconciles at the end.
- Low 12, 13 and 14 stay open (documented, not fixed this round).
