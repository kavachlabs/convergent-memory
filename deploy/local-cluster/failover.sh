#!/usr/bin/env bash
# Failover drill.
#   ./failover.sh          liveness only: kill one node (SIGKILL = crash), assert the LB keeps serving healthz,
#                          the node restarts and /ready returns. Works against the T0 stub.
#   ./failover.sh --full   adds the durability test: activate a room on node1 (its leader), stage signed claims
#                          through the LB and hold a WebSocket while killing node1, assert writes resume within
#                          the lease window, the socket reconnects, and no acknowledged write is lost.
#
# --full needs node >= 22 on the host and a cluster started by ./up.sh (fake DoH + ADMIN_TOKEN).
set -uo pipefail
cd "$(dirname "$0")"
FULL=0; [[ "${1:-}" == "--full" ]] && FULL=1
LB=${LB:-http://127.0.0.1:8080}
LEASE_WAIT=${LEASE_WAIT:-40}      # 20 s lease + restart + margin

# ---- CONFIG for --full ------------------------------------------------------------------------
# Real routes and signing: drill-client.ts (bundled here with esbuild, signs with @cm/client-core).
#   setup: 3 orgs with org-held keys: POST /v1/principals/verify {method, domain, pubkey} + the fake DoH
#          (compose service "doh") + POST /v1/principals/verify/complete; one agent token each minted locally
#          with the org key; reputations via the operator override /v1/admin/principals/reputation
#          (ADMIN_TOKEN from secrets/admin-token, set by up.sh).
#   write: POST /v1/rooms/<room>/stage with signed claims, 3 per round (one per org); a 2xx is an ack.
#   ws:    /v1/rooms/<room>/ws-ticket then /v1/rooms/<room>/ws?ticket=..., client-core reconnect logic.
#   check: retry only unacknowledged writes, then every round must promote (needs all 3 orgs' claims),
#          so a missing round proves an acknowledged write was lost.
ROOT="$(cd ../.. && pwd)"
DOH=${DOH:-http://127.0.0.1:8053}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/cm-drill.XXXXXX")
DRILL="$WORK/drill-client.mjs"
WRITE_AFTER_RECOVERY=${WRITE_AFTER_RECOVERY:-5}   # seconds of writes after the first post-kill ack
# -----------------------------------------------------------------------------------------------

fail() { echo "FAIL  $*"; exit 1; }
trap 'kill $(jobs -p) 2>/dev/null' EXIT
ok()   { echo "ok    $*"; }

healthz() { curl -s -m 3 -o /dev/null -w '%{http_code}' "$LB/v1/healthz"; }
for n in 1 2 3; do docker start "rooms-node$n" >/dev/null 2>&1 || true; done   # revive nodes left dead by a previous run
for _ in $(seq 1 30); do
  all=1; for n in 1 2 3; do [[ $(curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:700$n/ready") == 200 ]] || all=0; done
  (( all )) && break; sleep 1
done
[[ $(healthz) == 200 ]] || fail "cluster not healthy before the drill (run ./up.sh)"

# Which node leads the room? Objects stay on the node that first activates them (workerd cluster docs), so
# the drill activates the room through node1 directly before any other traffic touches it.
leader=node1
if (( FULL )); then
  "$ROOT/packages/server/node_modules/.bin/esbuild" drill-client.ts --bundle --platform=node --format=esm --target=node22 \
    --alias:@cm/client-core="$ROOT/packages/client-core/src/index.ts" --alias:@cm/shared="$ROOT/packages/shared/src/index.ts" \
    --log-level=warning --outfile="$DRILL" || fail "could not bundle drill-client.ts"
  [[ -s secrets/admin-token ]] || fail "secrets/admin-token missing (start the cluster with ./up.sh)"
  node "$DRILL" setup --lb "$LB" --admin "$(cat secrets/admin-token)" --doh "$DOH" --state "$WORK/state.json" || fail "drill setup failed"
  room=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).room)' "$WORK/state.json")
  enc=$(node -e 'console.log(encodeURIComponent(process.argv[1]))' "$room")
  code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:8781/v1/rooms/$enc/status")
  [[ $code == 200 ]] || fail "could not activate the room on node1 (HTTP $code)"
  ok "room $room activated on node1"
fi
echo "target node: $leader"

if (( FULL )); then
  node "$DRILL" ws --state "$WORK/state.json" --log "$WORK/ws.log" > "$WORK/ws.out" 2>&1 &
  wsc=$!
  node "$DRILL" write --state "$WORK/state.json" --log "$WORK/writes.jsonl" > "$WORK/writes.out" 2>&1 &
  writer=$!
  sleep 4
  grep -q '"m":"status open"' "$WORK/ws.log" 2>/dev/null && ok "websocket client connected (single-use ticket)" || fail "websocket client did not connect: $(tail -3 "$WORK/ws.out")"
  pre=$(grep -c '"status":2' "$WORK/writes.jsonl" 2>/dev/null || echo 0)
  (( pre > 0 )) || fail "no writes acknowledged before the kill: $(tail -3 "$WORK/writes.out")"
  ok "$pre writes acknowledged before the kill"
fi

echo "killing $leader (SIGKILL, simulates a crash) ..."
(( FULL )) && n0=$(grep -c '' "$WORK/writes.jsonl")
docker kill "rooms-$leader" >/dev/null || fail "docker kill failed"
t0=$(date +%s)

# `docker kill` counts as a manual stop, so the compose restart policy will NOT revive the container
# (a real crash would be restarted by systemd/k8s). Emulate the supervisor: start it again after RESTART_DELAY.
# The restarted instance gets a new identity and does not wait for its old lease to expire.
( sleep "${RESTART_DELAY:-3}"; docker start "rooms-$leader" >/dev/null ) &
# The LB must keep serving healthz from the other nodes meanwhile.
for _ in $(seq 1 10); do [[ $(healthz) == 200 ]] && break; sleep 1; done
[[ $(healthz) == 200 ]] && ok "healthz still served through the LB after the kill" || fail "LB stopped serving healthz"

if (( FULL )); then
  # Writes must resume (lease expiry ~20 s, restore from the bucket on a surviving node). Resumed = the first
  # acknowledged write after the first unacknowledged one that followed the kill.
  resumed=""; interrupted=""
  for _ in $(seq 1 "$LEASE_WAIT"); do
    r=$(tail -n +"$((n0 + 1))" "$WORK/writes.jsonl" | awk '!/"status":2/{b=1} b && /"status":2/{print "y"; exit} END{if(b)print "b"}' | head -1)
    [[ $r == b || $r == y ]] && interrupted=1
    [[ $r == y ]] && { resumed=$(( $(date +%s) - t0 )); break; }
    [[ -z "$interrupted" ]] && (( $(date +%s) - t0 > 25 )) && { resumed=never-interrupted; break; }
    sleep 1
  done
  [[ -n "$resumed" ]] || { kill "$writer" "$wsc" 2>/dev/null; fail "writes did not resume within ${LEASE_WAIT}s: $(tail -3 "$WORK/writes.out")"; }
  if [[ $resumed == never-interrupted ]]; then echo "warn  writes were never interrupted: the room was not led by $leader"
  else ok "writes were interrupted by the kill and acknowledged again ${resumed}s after it"; fi
  sleep "$WRITE_AFTER_RECOVERY"
  kill "$writer" 2>/dev/null; wait "$writer" 2>/dev/null
  echo "---- writer timeline around the kill (one line per write; 'no response' = not acknowledged) ----"
  awk '{l[NR]=$0} /no response|HTTP [^2]/{if(!f)f=NR; e=NR} END{if(!f){print "  (every write was acknowledged)"; exit}
       s=f-3; if(s<1)s=1; t=e+3; if(t>NR)t=NR; for(i=s;i<=t;i++)print "  " l[i]}' "$WORK/writes.out"
  echo "-------------------------------------------------------------------------------------------------"
  failed=$(grep -cE "no response|HTTP [^2]" "$WORK/writes.out" || true)
  echo "info  writes not acknowledged during the failover: $failed (retried by check, as a client would)"

  # WebSocket clients reconnect on their own (fresh single-use ticket each time).
  reopened=""; dropped=""
  for _ in $(seq 1 "$LEASE_WAIT"); do
    grep -q '"m":"status reconnecting"' "$WORK/ws.log" && dropped=1
    if [[ -n "$dropped" ]] && awk '/"status reconnecting"/{d=1} d && /"status open"/{f=1} END{exit !f}' "$WORK/ws.log"; then reopened=1; break; fi
    [[ -z "$dropped" ]] && (( $(date +%s) - t0 > 25 )) && break
    sleep 1
  done
  kill "$wsc" 2>/dev/null; wait "$wsc" 2>/dev/null
  echo "---- websocket client log ----"; sed 's/^/  /' "$WORK/ws.out"; echo "------------------------------"
  if [[ -z "$dropped" ]]; then echo "info  websocket never dropped (its connection did not run through the killed node)"
  elif [[ -n "$reopened" ]]; then ok "websocket client was disconnected by the kill and reconnected"
  else fail "websocket client did not reconnect"; fi

  node "$DRILL" check --state "$WORK/state.json" --log "$WORK/writes.jsonl" || fail "acknowledged writes were lost"
  ok "no acknowledged write lost"
fi

for _ in $(seq 1 30); do
  c=$(curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:700${leader#node}/ready"); [[ $c == 200 ]] && break; sleep 1
done
[[ $c == 200 ]] && ok "$leader restarted and /ready is 200" || fail "$leader did not become ready again"
(( FULL )) && rm -rf "$WORK"
echo "PASS"
