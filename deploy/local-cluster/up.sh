#!/usr/bin/env bash
# Build both bundles, stage them (rooms with ADAPTER=workerd; dream from dream/wrangler.jsonc), generate the local
# secrets, start the cluster, wait for the LB and the dream worker.
#
# Secrets never go into a staged wrangler.jsonc (review L11): they are written to secrets/rooms.env and
# secrets/dream.env and handed to workerd with --env-file (variables become string bindings at runtime).
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"
if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  (cd "$ROOT" && pnpm --filter @cm/server build && pnpm --filter @cm/dream build)
fi
[[ -f "$ROOT/packages/server/dist/gateway.js" ]] || { echo "missing packages/server/dist/gateway.js"; exit 1; }
[[ -f "$ROOT/packages/dream/dist/dream.js" ]] || { echo "missing packages/dream/dist/dream.js"; exit 1; }

# --- rooms: same wrangler.jsonc; only non-secret vars change. ------------------------------------------------
# workerd's default outbound for wrangler configs reaches public addresses only, so the fake DoH resolver and the
# dream worker have TEST-NET-2 addresses on the "drill" network (see docker-compose.yml).
# Preserve bind-mount directory inodes if containers are already running while refreshing staged files cleanly.
mkdir -p stage/dist
rm -rf stage/dist/* stage/wrangler.jsonc
cp "$ROOT/packages/server/dist/gateway.js" stage/dist/gateway.js
# FOUNDING_PRINCIPALS (comma-separated org ids, default empty) seeds the nightly reputation run; see deploy/README.
FOUNDERS=${FOUNDING_PRINCIPALS:-}
[[ $FOUNDERS =~ ^[a-z0-9:.,\ _-]*$ ]] || { echo "FOUNDING_PRINCIPALS has unexpected characters"; exit 1; }
VARS='"vars": { "ADAPTER": "workerd", "TRUSTED_PROXIES": "198.51.100.80", "FOUNDING_PRINCIPALS": "'"$FOUNDERS"'", "DOH_RESOLVER_URL": "http://198.51.100.53:8787/dns-query", "EVENTS_WEBHOOK_URL": "http://198.51.100.60:8787/events", "INTERNAL_ALLOWED_IPS": "198.51.100.60" }'
sed -E 's#"vars": *\{[^}]*\}#'"$VARS"'#' "$ROOT/packages/server/wrangler.jsonc" > stage/wrangler.jsonc
grep -q '"ADAPTER": "workerd"' stage/wrangler.jsonc || { echo "failed to set ADAPTER=workerd"; exit 1; }

# --- dream: prebundled worker + the self-hosted config (no service bindings, no crons). ------------------------
mkdir -p stage-dream/dist
rm -rf stage-dream/dist/* stage-dream/wrangler.jsonc
cp "$ROOT/packages/dream/dist/dream.js" stage-dream/dist/dream.js
cp dream/wrangler.jsonc stage-dream/wrangler.jsonc
chmod -R a+rX stage stage-dream

# --- local secrets (generated once, kept across restarts; ./down.sh --purge deletes them). ---------------------
mkdir -p secrets
gen() { [[ -s "secrets/$1" ]] || { (umask 077; eval "$2" | tr -d '\n' > "secrets/$1"); }; }
gen admin-token     'openssl rand -hex 24'
gen metrics-token   'openssl rand -hex 24'
gen events-token    'openssl rand -hex 32'
gen rooms-rpc-token 'openssl rand -hex 32'
gen run-token       'openssl rand -hex 32'
gen verify-challenge-secret 'openssl rand -hex 32'
gen log-signing-key "node -e \"process.stdout.write(require('crypto').generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'der'}).toString('base64url'))\""
{
  echo "ADMIN_TOKEN=$(cat secrets/admin-token)"
  echo "METRICS_TOKEN=$(cat secrets/metrics-token)"   # read-only; the dashboard uses this, not ADMIN_TOKEN
  echo "LOG_SIGNING_KEY=$(cat secrets/log-signing-key)"
  echo "EVENTS_TOKEN=$(cat secrets/events-token)"
  echo "ROOMS_RPC_TOKEN=$(cat secrets/rooms-rpc-token)"
  echo "VERIFY_CHALLENGE_SECRET=$(cat secrets/verify-challenge-secret)"
} > secrets/rooms.env
{
  echo "EVENTS_TOKEN=$(cat secrets/events-token)"
  echo "RUN_TOKEN=$(cat secrets/run-token)"
  echo "ROOMS_RPC_TOKEN=$(cat secrets/rooms-rpc-token)"
} > secrets/dream.env
# Local only: the containers run as uid 65532 and must read the bind mounts. Production: a secret store + tmpfs.
chmod 644 secrets/rooms.env secrets/dream.env
./gen-cluster-key.sh

already_running=0
if docker ps --format '{{.Names}}' | grep -qE '^rooms-(node1|node2|node3|dream)$'; then
  already_running=1
fi
docker compose up -d
if (( already_running )); then
  # Reload freshly staged gateway.js / dream.js and --env-file bindings inside running workerd containers.
  docker compose restart node1 node2 node3 dream
fi
echo "waiting for LB (http://127.0.0.1:8080/v1/healthz) ..."
for i in $(seq 1 60); do
  if curl -fsS -m 2 http://127.0.0.1:8080/v1/healthz >/dev/null 2>&1; then
    echo "LB up after ~${i}s"
    for j in $(seq 1 30); do
      if curl -fsS -m 2 http://127.0.0.1:8790/healthz >/dev/null 2>&1; then echo "dream up"; exit 0; fi
      sleep 1
    done
    echo "dream worker did not become healthy; recent logs:"; docker compose logs --tail=40 dream
    exit 1
  fi
  sleep 1
done
echo "cluster did not become healthy; recent logs:"; docker compose logs --tail=40 node1 node2 node3 s3-init
exit 1
