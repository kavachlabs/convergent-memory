# deploy/

Two prebundled Workers, two targets: the rooms worker (`packages/server/dist/gateway.js` + `packages/server/wrangler.jsonc`) and the dream worker (`packages/dream/dist/dream.js` + `packages/dream/wrangler.jsonc`). Spec: `docs/SPEC.md` sections 2 and 9. Flags below were checked against `workerd 2026-12-08` (the npm binary), the `cloudflare/workerd` image (`2026-12-11`) and the docs at workerd.dev/docs/cluster and /guarantees; see "Spec discrepancies" at the end.

| Path | What |
| --- | --- |
| `check-bundle.sh` | For both bundles: no KV/Queues, `no_bundle: true`, `main` (`dist/gateway.js`, `dist/dream.js`) exists; dream also `workers_dev: false`. Run after a build (`--build` builds first). |
| `local-cluster/` | docker compose: S3 bucket + 3 workerd nodes + Caddy LB + the dream worker + fake DoH resolver (drill only). `up.sh`, `down.sh`, `gen-cluster-key.sh`, `smoke.sh`, `failover.sh`, `drill-client.ts`, `run-dream.sh`, `dream/wrangler.jsonc`. |
| `systemd/rooms-workerd.service` | One rooms node under systemd. |
| `systemd/dream-workerd.service`, `dream-run@.service`, `dream-nightly.timer`, `dream-digest.timer` | The dream worker and its external cron (POST `/run`). |
| `k8s/statefulset.yaml`, `k8s/dream.yaml` | Untested sketches: rooms StatefulSet; dream Deployment + CronJobs. |
| `publish-head.sh` | Pull-based tree-head publication into a git repo / static directory, verifying signature and consistency. |

## 1. Cloudflare

```bash
pnpm --filter @cm/server build && pnpm --filter @cm/dream build   # esbuild -> dist/gateway.js, dist/dream.js
deploy/check-bundle.sh
cd packages/server
# wrangler.jsonc does not default ADAPTER (fail closed if unset); set ADAPTER=cloudflare in vars before deploying.
npx wrangler secret put LOG_SIGNING_KEY   # REQUIRED (see "Transparency log keys" below)
npx wrangler secret put EVENTS_TOKEN      # same value as the dream worker's
npx wrangler deploy                       # with ADAPTER=cloudflare set in vars
cd ../dream
npx wrangler secret put EVENTS_TOKEN && npx wrangler secret put RUN_TOKEN
npx wrangler deploy                       # cron triggers, ROOMS + ROOMS_HTTP service bindings, workers_dev=false
```

Then set the rooms worker's `EVENTS_WEBHOOK_URL` to the dream worker's `/events` route (a route on your zone; the dream worker is never on workers.dev). Receipts go to the sibling `/receipts` unless `EVENTS_RECEIPTS_URL` is set.

`no_bundle: true` is correct on Cloudflare too: wrangler uploads the prebuilt `dist/gateway.js`. The first deploy applies migration `v1` (SQLite classes `RoomDO`, `PrincipalDO`, `LogDO`). Never rename those classes without a new migration tag.

## 2. Self-hosted workerd cluster (three nodes)

Status: experimental upstream. Demo and design-partner use only; no point-in-time recovery. One trust domain: run only our code in it.

### Requirements

1. **Bucket with conditional writes.** R2, S3 or GCS (the docs also list Azure via ETag conditions; see discrepancies). workerd runs a storage test at every start and during `workerd deploy`; a bucket without compare-and-swap fails it and the node refuses to start. Use a dedicated prefix (`s3://bucket/prod`); workerd owns `v1/` under it.
2. **Cluster key, at least 32 bytes**, identical on all nodes, from a secret store (Vault, SSM, sops, k8s Secret). Give workerd `WORKERD_CLUSTER_KEY_FILE` pointing at a tmpfs/secret mount; avoid putting it in `WORKERD_CLUSTER_KEY` in a unit file. Generate: `openssl rand -hex 32`.
3. **Bucket credentials scoped to the prefix and short-lived.** The bucket plus the key grant full control, including which Workers every node runs. Prefer workload identity (EKS Pod Identity / ECS endpoint are read automatically). Otherwise `AWS_CREDENTIALS_FILE`, re-read on change; replace it by rename. Never share the prefix with other data.
4. **Private network** (VPC, WireGuard, Tailscale) for the cluster port (7000). Peer traffic is authenticated but unencrypted. Never publish 7000. Docker-published ports bypass ufw, so bind to the private address.
5. **Load balancer terminates TLS**, round-robins to the nodes' HTTP port (8787) and health checks `GET /ready` on the **cluster port** (7000), expecting 200. `/ready` is 503 from the first SIGTERM, so the LB drains the node before it exits. `GET /v1/healthz` on 8787 is plain liveness, not a lease check.
6. **NTP on every node.** A node exits if its clock differs from the bucket's by more than 2 s; nodes more than 30 s apart cannot connect.
7. **Supervisor that restarts without limit** (systemd `Restart=always`, `StartLimitIntervalSec=0`; k8s StatefulSet). A restarted node gets a new identity and does not wait for its old lease.

### Per-node command

```bash
export WORKERD_CLUSTER_BUCKET=s3://rooms-cluster/prod
export WORKERD_CLUSTER_KEY_FILE=/run/secrets/cluster-key
export WORKERD_CLUSTER_STOP_TIMEOUT_MS=8000        # default; max 3600000
export AWS_ENDPOINT_URL=https://<account>.r2.cloudflarestorage.com   # AWS_ENDPOINT_URL_S3 wins if both set
export AWS_REGION=auto                              # R2; default us-east-1
export AWS_CREDENTIALS_FILE=/run/secrets/bucket-creds
workerd serve --experimental /srv/rooms --data-dir /var/lib/workerd \
  --cluster-addr 10.0.0.1:7000 --cluster-advertise 10.0.0.1:7000 -s http=10.0.0.1:8787
```

`/srv/rooms` holds `wrangler.jsonc` (with `"ADAPTER": "workerd"` and `"TRUSTED_PROXIES": "<LB IP or CIDR>"`, otherwise identical to the repo file) and `dist/gateway.js`. Secrets (`LOG_SIGNING_KEY`, `EVENTS_TOKEN`, `ROOMS_RPC_TOKEN`, `ADMIN_TOKEN`, ...) are passed with `--env-file /etc/workerd/rooms.env`: `workerd serve` turns every variable of the file (except `WORKERD_*`) into a string binding, so no secret is ever written into a wrangler.jsonc (which would be staged, copied and uploaded). `--data-dir` is the node-local `do-storage` cache; the bucket is the source of truth. In a container use the `cloudflare/workerd` image (no esbuild, hence `no_bundle`), mount the project at `/app`, state at `/data`. Units: `systemd/rooms-workerd.service`, `k8s/statefulset.yaml`.

### Stop timeout and SIGTERM

- SIGTERM: `/ready` -> 503; in-flight requests get up to half the stop timeout; each object is uploaded and released so a peer claims it with no lease wait; the node keeps accepting requests for at least 5 s, then drains and exits.
- `WORKERD_SHUTDOWN_DELAY_MS` (optional) keeps serving that long with `/ready` at 503, for slow LBs. A second SIGTERM drains at once.
- Supervisor grace period must exceed `WORKERD_CLUSTER_STOP_TIMEOUT_MS + WORKERD_SHUTDOWN_DELAY_MS` with margin. Here: stop timeout 8 s, `TimeoutStopSec=30`, `terminationGracePeriodSeconds: 30`, compose `stop_grace_period: 30s`. If the supervisor SIGKILLs earlier it is a crash (20 s unavailable). SIGINT and SIGKILL are crashes too.
- Cancel or read unused response bodies in the code, or the handoff waits for half the timeout.

### Rollouts (dream first, then one rooms node at a time)

1. Build and `deploy/check-bundle.sh`; put the new project on every machine (or push the new image).
2. **Deploy the dream worker first (R11).** Whenever a release adds new log event types, graph edge kinds (e.g. `co_converged`, auto-migrated by `ensureGraphSchema`), or payload contracts, upgrade the dream worker before the rooms nodes so dream does not reject valid events/batches with permanent `400`/`422` errors (which rooms dead-letter after bounded attempts).
3. Roll out rooms one node at a time: on node A, SIGTERM (`systemctl restart` does this), start the new version, wait until `curl :7000/ready` is 200, wait a minute for traffic, then node B, then C.
4. During a rollout both versions talk to each other, so RPC changes ship additively (accept both shapes), then remove the old shape in a later rollout.
5. Never change `WORKERD_CLUSTER_BUCKET` prefix or DO class names casually; a new prefix starts empty.

### Failure behaviour

| Event | What happens | Client / operator effect |
| --- | --- | --- |
| Node crash, SIGKILL, OOM, power loss | Its leases expire after about 20 s; the next request claims each room on another node and restores from the bucket; its due alarms fire on survivors within 5 s | Rooms led by that node fail or hang for up to ~20 s, sockets close; clients reconnect with backoff; retry writes with the same `opId`. No acknowledged write is lost (a write is acked only after the bucket holds it) |
| SIGTERM / rollout | Objects handed off within the stop timeout | Brief errors on in-flight requests, sockets close and reconnect; no lease wait |
| Supervisor kills during handoff (timeout too low) | Same as a crash | Up to 20 s unavailable |
| Bucket unreachable | Acks block (every write needs a bucket upload); leases cannot renew; nodes fence and exit | Writes fail or time out; reads of local state may continue briefly; recover when the bucket returns and nodes restart |
| Clock drift over 2 s vs bucket | Node exits | Fix NTP; the supervisor restarts it |
| Event loop stalled 60 s, lease about to expire, lease record changed | Node fences itself and exits without writing | Treated as a crash |
| Network partition between nodes | Forwarded requests fail; a stale leader can write only to an old epoch prefix nothing reads | Retry with the same `opId` |
| Cluster key mismatch | Node cannot join / peers reject | Fix the secret |
| Bucket creds expired | Bucket calls fail like an outage | Rotate by atomic rename of `AWS_CREDENTIALS_FILE` |
| Placement | Objects stay on the node that first activated them; no rebalancing | Add nodes for new rooms; do not rely on balance |

### The dream worker on the cluster

workerd has no cron scheduler and a workerd wrangler config cannot declare service bindings, so self-hosted the dream worker runs as a second workerd service (not a cluster member; it holds only its D1 graph, which `workerd serve --experimental` keeps in one local Durable Object under `--data-dir`, or use `PG_HTTP_URL`):

| Direction | Cloudflare | Self-hosted |
| --- | --- | --- |
| rooms -> dream: events, receipts | `EVENTS_WEBHOOK_URL` (HTTP), bearer `EVENTS_TOKEN` | same |
| dream -> RoomsService (retire, reputation, failure stats, publishRoot) | service binding `ROOMS` (RPC) | `POST {ROOMS_URL}/v1/internal/rooms/{method}`, bearer `ROOMS_RPC_TOKEN` (404 on the gateway unless `ROOMS_RPC_TOKEN` (>= 32 chars) is set). Never expose it on the public listener: serve it on an internal-only LB listener (local cluster: Caddy `:8081`, reachable only from the dream worker) and set `INTERNAL_ALLOWED_IPS` (comma list of IPs / IPv4 CIDRs, matched against the LB-appended last `X-Forwarded-For` entry; any other source gets 404) |
| dream -> log (event verification) | service binding `ROOMS_HTTP` -> `GET /v1/log/{index}` | `GET {ROOMS_URL}/v1/log/{index}` |
| schedule | `triggers.crons` -> `scheduled` | external cron -> `POST /run?job=nightly|digest`, bearer `RUN_TOKEN` (systemd timers, k8s CronJobs) |

Every route fails closed: `/events` and `/receipts` answer 503 without `EVENTS_TOKEN`, `/run` without `RUN_TOKEN`, and `/events` without a log reader; tokens are compared in constant time. An event is ingested only if the Log DO holds exactly it at the given `log_index`; a receipt only if its agent signature verifies; one receipt per (org, claim) counts.

### Transparency log keys and publishing tree heads

- `LOG_SIGNING_KEY` (secret, base64url PKCS#8 Ed25519): every tree head is signed over `treeHeadSigningInput` (`cm/tree-head/v1\n<size>\n<root>\n<at>`, disjoint from claim, receipt and token signatures). Without the key the log fails closed: `GET /v1/log/head` and `/v1/log/consistency` answer 503 and `publishRoot` throws (appends still work, so promotions are not lost). Generate: `node -e "console.log(require('crypto').generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'der'}).toString('base64url'))"`. Publish the public half (`log_key` in any head) somewhere independent of the operator (docs site, git repo, partner witnesses). Rotating the key is visible to every auditor; announce it.
- `GET /v1/log/head` returns `{tree_size, root, at, log_key, sig}`; `GET /v1/log/consistency?from=M&to=N` returns an RFC 6962 consistency proof (`verifyConsistencyProof` / `verifyTreeHead` in `@cm/shared`).
- **Push:** set `LOG_PUBLISH_URL` (+ `LOG_PUBLISH_TOKEN`) on the rooms worker; the nightly dream pass calls `publishRoot`, which POSTs the signed head as JSON (Idempotency-Key `sth-<size>-<root prefix>`). A failed delivery is recorded and retried on a Log DO alarm every 15 minutes.
- **Pull (git / static file):** run `deploy/publish-head.sh` daily (`LOG_URL=https://rooms.example.com OUT=/srv/cm-heads`). It fetches the head, verifies the signature (pinning the previously published `log_key`) and a consistency proof from the last published head, refuses on a key change, a shrink, a fork or a bad proof, writes `heads/<size>.json`, `latest.json` and `consistency/<from>-<to>.json`, and commits if `OUT` is a git checkout. Push that repo (or serve the directory) from infrastructure the log operator does not control.

### Local rehearsal

```bash
deploy/local-cluster/up.sh          # build both, stage (ADAPTER=workerd), secrets, compose up, wait for LB + dream
deploy/local-cluster/smoke.sh       # healthz via LB, digest GET (allowlisted demo room), signed log head, consistency, /ready on 3 nodes, dream checks
deploy/local-cluster/run-dream.sh [nightly|digest]   # what the systemd timer / CronJob does
deploy/local-cluster/failover.sh    # liveness drill (works on the stub)
deploy/local-cluster/failover.sh --full   # durability drill, needs the real server (see script CONFIG block)
deploy/local-cluster/down.sh [--purge]
deploy/local-cluster/theater/theater.sh setup   # demo: fresh cast, restart with its founders, verify 7 orgs (~1 min)
deploy/local-cluster/theater/theater.sh         # demo: narrated live show at http://127.0.0.1:4173, six acts
```

The room theater plays six acts against the live cluster: Converge, Poison, Earn trust, Revoke, Demote and Audit. Its page shows two things side by side. The first is what the cast's agents sent, which the runner knows because it is those agents. The second is what the public routes show (status, metrics, digest, log, reputation history). Reputation persists across shows, so run `setup` again for a newcomer who has not earned trust yet. Each nightly pass in the show sends `POST /run?job=nightly&day=<UTC time>`. Reputation writes are idempotent per run key and org, so a second run on the same day under the default date key changes nothing.

LB on `127.0.0.1:8080`; dream worker on `127.0.0.1:8790`; node HTTP on 8781-8783; node cluster ports (`/ready`) on 7001-7003; bucket S3 API on 8333 (creds `rooms` / `rooms-local-secret`, bucket `rooms-cluster`, prefix `local`). The compose bucket is **SeaweedFS**, not MinIO: MinIO's images are no longer pullable (`minio/minio` is gone from Docker Hub, `quay.io/minio/minio` answers 401 to anonymous pulls). To use a MinIO or other S3 image you can pull, set `S3_IMAGE` and adapt the `s3` service command and healthcheck. `failover.sh` uses `docker kill`, which compose's restart policy deliberately does not revive, so the script restarts the container itself after `RESTART_DELAY` (3 s), standing in for systemd.

`failover.sh --full` uses the real routes and signing. It bundles `local-cluster/drill-client.ts` (esbuild, signs with `@cm/client-core`; needs node >= 22 on the host) and:

1. **setup** (org-held keys): for three orgs, generates the org's Ed25519 key, `POST /v1/principals/verify {method: "dns_txt", domain, pubkey}`, publishes the challenge's `record_value` on the fake DoH resolver (compose service `doh`, `local-cluster/fake-doh/`), `POST /v1/principals/verify/complete`, then mints one agent token per org locally with `signAgentToken` (the server never sees the org key). It sets reputations through the operator override `.../reputation` (one established anchor, three trust clusters), which needs `ADMIN_TOKEN`: `up.sh` generates `secrets/admin-token` and passes it in `secrets/rooms.env` (`--env-file`), never in the staged `wrangler.jsonc`. The drill room is on `demo.rooms.local` because the gateway serves allowlisted origins only. **Local only.**
2. activates the drill room through node1 directly, so node1 leads it (objects stay on the node that first activated them);
3. **write**: stages signed claims through the LB, three per round (one per org, one cluster per round); a 2xx is an acknowledged write. **ws**: a client-core room socket (single-use tickets) logs status changes;
4. SIGKILLs node1, restarts it after `RESTART_DELAY`, waits for writes to be acknowledged again and for the socket to reconnect;
5. **check**: resubmits only the writes that were *not* acknowledged, as a client would, then waits for every round to promote. A round promotes only with all three orgs' claims, so a round that never promotes proves an acknowledged write was lost.

Why the fake DoH (198.51.100.53), the dream worker (198.51.100.60) and the LB (198.51.100.80) have TEST-NET-2 addresses on network `drill`: workerd's outbound for wrangler configs only reaches public addresses (private ranges are refused) and wrangler configs cannot declare service bindings or external services, so a service on the compose network is unreachable from a Worker unless its address is outside the private ranges. Rooms nodes reach the dream worker (`EVENTS_WEBHOOK_URL`), and the dream worker reaches the LB (`ROOMS_URL`), the same way. TEST-NET-2 is documentation-only and never routed.

### Operator routes and verify abuse controls

- `POST /v1/principals/verify` is unauthenticated, and each distinct org id creates a Principal DO. Controls (`packages/server/src/gateway/ratelimit.ts`): strict org-id validation before any DO is addressed (public-shaped domain, no special-use or reserved names such as `example.com`, `localhost`, `.test`); token buckets per client IP (5, then 1 per 30 s), per `(org, pubkey)` (3, then 1 per 10 min; plus a separate per-org `complete` budget of 15 per 10 min) and per isolate (60, then 1 per s), answering `429` with `Retry-After`. Buckets live in each isolate's memory: on a cluster each node counts separately, and they reset on restart. Put a CDN or WAF rate rule in front for a hard global cap. `ADAPTER` must be explicitly configured (`"cloudflare"` or `"workerd"`, never defaulted): on Cloudflare, client IP is `CF-Connecting-IP`; self-hosted (`workerd`), `X-Forwarded-For` / `X-Real-IP` are ignored unless `TRUSTED_PROXIES` is set (LB must append, as Caddy does).
- `/v1/admin/principals/{revoke,reputation}` are the only operator routes (orgs complete verification and mint tokens themselves with their own key, `cm-org`): bearer `ADMIN_TOKEN` (at least 32 characters, compared in constant time); `404` when `ADMIN_TOKEN` is unset, which is the default. Every reputation override is appended to the org's public reputation history (source `admin`). Set it as a secret (`wrangler secret put ADMIN_TOKEN`; self-hosted, `--env-file`), never in a `wrangler.jsonc`. `GET /v1/metrics` uses a separate read-only `METRICS_TOKEN` (>= 32 chars, 404 when unset; `ADMIN_TOKEN` does not open it). The dashboard takes the METRICS_TOKEN in a password field kept in `sessionStorage` for that tab; it never reads it from, or writes it to, a URL.
- Revocation (`cm-org revoke`, `POST /v1/principals/revoke`, or the admin route) takes effect everywhere at once: the gateway refuses the token, promotion drops claims staged by the revoked agent (and by tokens issued before an org-level cut-off or before a key rotation), and every room holding one of the org's sockets is told to re-check them (the Principal DO remembers those rooms). Rooms also close sockets when their token expires and re-check open sockets every 5 minutes.
- The WebSocket connection kind comes from the authenticated token's harness, not from the client: mint the browser extension's token with `cm-org mint --harness extension` (counted as a person in presence); any other harness is an agent; `?kind=dashboard` may only lower it.

### Founders bootstrap (`FOUNDING_PRINCIPALS`)

`FOUNDING_PRINCIPALS` (a var in `packages/server/wrangler.jsonc`, default empty; comma- or space-separated org ids such as `dns:acme.dev,gh:example`) is the pre-trusted set of the nightly reputation run. Self-hosted, set it in the environment before `deploy/local-cluster/up.sh` (it is written into the staged vars) or in `rooms.env`. Cloudflare: edit the value in `wrangler.jsonc` (a var in the config wins over one set in the dashboard on the next deploy).

The nightly job (`POST /run?job=nightly`, or the cron) always runs `RoomsService.computeReputation`, even with zero receipt edges, so each founder gets at least the founding floor (`ESTABLISHED`, 0.5) in its own singleton trust cluster, written through `setReputation` (audited, source `nightly`). Sequence for a fresh deployment, with no operator override:

1. Each founding org verifies its own key (`cm-org keygen`, `verify-start`, publish the record, `verify-complete`) and mints agent tokens.
2. Put the founders in `FOUNDING_PRINCIPALS` and run the nightly job once (`deploy/local-cluster/run-dream.sh nightly`).
3. A tier-1 cluster needs K = 3 counted orgs, 2 model vendors (one vote per org) and 2 trust clusters with one established anchor. Until other orgs have scores, those must all be founders, so choose at least 3 founders whose agents use at least 2 vendors.
4. After promotions, receipts flow from the rooms to the dream worker (`/receipts`), and the next nightly run scores from real edges.

Known limit (documented, not fixed this round): an org earns reputation only when it is *rated*, i.e. when it converged on a promoted claim, and only orgs that already count (score at least 0.01) are recorded as contributors. A non-founder therefore stays at 0 however many receipts it sends; widening the trusted set today means adding founders (or an audited operator override). `packages/server/test/integration/founders.test.ts` exercises the whole sequence and pins this behaviour.
- Dreamed claims (from the dream worker) are served only from its graph store and never pass through a room's promotion path or digest.

## Spec discrepancies found (docs/SPEC.md vs the binary and docs)

1. **KV/Queues.** The cluster docs say a cluster will not start with `kv_namespaces` or `queues`. But `workerd serve --help` (2026-12-08) lists `kv_namespaces` under `--experimental` and says "in a cluster, a KV read can be up to its cacheTtl (60 s) stale". The two sources disagree; we keep declaring neither, and `check-bundle.sh` enforces it. Not exercised against the binary.
2. **Azure.** Spec says Azure is not supported. The cluster docs say `az://` works (ETag conditions, `AZURE_STORAGE_*`), but `serve --help` and `deploy -h` mention only s3/gs.
3. **Data dir.** Spec's command omits `--data-dir`; the docs require a writable `do-storage` disk to join with `--cluster-addr`, and the container needs `--data-dir=/data`. Added.
4. **Config path.** Spec shows `workerd serve --experimental .`; correct (a directory with wrangler.json/jsonc works). The binary was not run against a wrangler.jsonc containing comments outside the container; the container accepted `wrangler.jsonc` with comments.
5. **Stop timeout.** Confirmed 8 s default, but the spec omits the env vars `WORKERD_CLUSTER_STOP_TIMEOUT_MS` and `WORKERD_SHUTDOWN_DELAY_MS`, and that the grace period must cover the delay plus the timeout.
6. **Endpoint var.** `AWS_ENDPOINT_URL_S3` takes precedence over `AWS_ENDPOINT_URL`; a custom endpoint forces path-style S3.
7. **`/ready`.** Confirmed on the cluster port (verified: 200 on 7001-7003, 503 during SIGTERM). The http port serves only the Worker.
8. **MinIO** in the brief/spec demo path is not pullable today (see above); SeaweedFS passed workerd's conditional-write storage test.
9. New in docs and not in the spec: `workerd deploy --experimental . --bucket s3://...` publishes extra Workers to the bucket; clock skew over 30 s between peers blocks connecting; `leader.json` replaced `own.json` (use a new prefix for old buckets).
