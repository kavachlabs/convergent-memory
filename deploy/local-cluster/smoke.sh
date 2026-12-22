#!/usr/bin/env bash
# Smoke test: healthz through the LB, a digest GET, the signed log head, /ready on every node's cluster port, and
# the dream worker (healthz, fail-closed /events, an authenticated POST /run?job=digest that reaches RoomsService).
# Digest check: the gateway serves only allowlisted rooms (M4), so it reads a room under the demo origin
# (web:demo.rooms.local/..., the same pattern the failover drill uses) and expects 200; a 404 is a failure.
set -uo pipefail
LB=${LB:-http://127.0.0.1:8080}
fail=0
ok()   { echo "ok    $*"; }
bad()  { echo "FAIL  $*"; fail=1; }
skip() { echo "skip  $*"; }

code=$(curl -s -m 5 -o /tmp/cm-healthz.$$ -w '%{http_code}' "$LB/v1/healthz")
[[ $code == 200 ]] && ok "healthz via LB: $(cat /tmp/cm-healthz.$$)" || bad "healthz via LB: HTTP $code"
rm -f /tmp/cm-healthz.$$

# An allowlisted room (web:demo.rooms.local/smoke-<ts>), percent-encoded as one path segment.
room="web%3Ademo.rooms.local%2Fsmoke-$(date +%s)"
code=$(curl -s -m 10 -o /tmp/cm-digest.$$ -w '%{http_code}' "$LB/v1/rooms/$room/digest")
if [[ $code == 200 ]] && grep -q '"digest_version"' /tmp/cm-digest.$$; then ok "digest GET $room: $(head -c 120 /tmp/cm-digest.$$)"
else bad "digest GET $room: HTTP $code $(head -c 200 /tmp/cm-digest.$$)"; fi
rm -f /tmp/cm-digest.$$

for i in 1 2 3; do
  code=$(curl -s -m 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:700$i/ready")
  [[ $code == 200 ]] && ok "node$i /ready" || bad "node$i /ready: HTTP $code"
done
code=$(curl -s -m 5 -o /tmp/cm-head.$$ -w '%{http_code}' "$LB/v1/log/head")
if [[ $code == 200 ]] && grep -q '"sig"' /tmp/cm-head.$$ && grep -q '"log_key"' /tmp/cm-head.$$; then ok "signed log head: $(head -c 160 /tmp/cm-head.$$)"
else bad "log head: HTTP $code $(head -c 200 /tmp/cm-head.$$)"; fi
rm -f /tmp/cm-head.$$
code=$(curl -s -m 5 -o /tmp/cm-cons.$$ -w '%{http_code}' "$LB/v1/log/consistency?from=0&to=0")
if [[ $code == 200 ]] && grep -q '"to_root"' /tmp/cm-cons.$$; then ok "log consistency route"
else bad "log consistency: HTTP $code $(head -c 200 /tmp/cm-cons.$$)"; fi
rm -f /tmp/cm-cons.$$

DREAM=${DREAM:-http://127.0.0.1:8790}
cd "$(dirname "$0")"
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$DREAM/healthz")
[[ $code == 200 ]] && ok "dream healthz" || bad "dream healthz: HTTP $code"
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -X POST -d '{}' "$DREAM/events")
[[ $code == 401 ]] && ok "dream /events without a token: 401" || bad "dream /events without a token: HTTP $code (want 401)"
if [[ -s secrets/run-token ]]; then
  code=$(curl -s -m 60 -o /tmp/cm-run.$$ -w '%{http_code}' -X POST -H "authorization: Bearer $(cat secrets/run-token)" "$DREAM/run?job=digest")
  [[ $code == 200 ]] && ok "dream POST /run?job=digest: $(head -c 120 /tmp/cm-run.$$)" || bad "dream /run: HTTP $code $(head -c 200 /tmp/cm-run.$$)"
  rm -f /tmp/cm-run.$$
else skip "dream /run: secrets/run-token missing"; fi
exit $fail
