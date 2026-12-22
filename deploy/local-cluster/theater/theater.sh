#!/usr/bin/env bash
# Room theater: a narrated live demo against the local workerd cluster.
#
#   ./theater.sh setup   invent a cast, restart the cluster with its founders as FOUNDING_PRINCIPALS, verify every
#                        org (about 4 minutes: the gateway rate-limits verification per IP) and make the founders
#                        anchors with one nightly reputation pass. Run once; every show reuses the cast.
#   ./theater.sh         start the show at http://127.0.0.1:4173 (a fresh room each time). Ctrl-C to stop.
#
# Needs node >= 22 and docker. Each show uses a new room, but reputations persist: run setup again for a cast whose
# newcomer has not earned trust yet.
set -euo pipefail
cd "$(dirname "$0")"
HERE=$(pwd)
ROOT="$(cd ../../.. && pwd)"
LB=${LB:-http://127.0.0.1:8080}
DOH=${DOH:-http://127.0.0.1:8053}
DREAM=${DREAM:-http://127.0.0.1:8790}
PORT=${PORT:-4173}
STATE="$HERE/.state/cast.json"
BUNDLE="$HERE/.state/theater.mjs"
SECRETS="$HERE/../secrets"
mkdir -p .state
# Shared design system (css + self-hosted fonts) for the page: .state/ui/index.css. The server must serve /ui/* from .state/ui.
node "$ROOT/packages/ui-tokens/scripts/copy-to.mjs" "$HERE/.state/ui"

"$ROOT/packages/server/node_modules/.bin/esbuild" theater.ts --bundle --platform=node --format=esm --target=node22 \
  --alias:@cm/client-core="$ROOT/packages/client-core/src/index.ts" --alias:@cm/shared="$ROOT/packages/shared/src/index.ts" \
  --log-level=warning --outfile="$BUNDLE"

if [[ "${1:-}" == "setup" ]]; then
  founders=$(node "$BUNDLE" cast --state "$STATE")
  echo "cast: founders $founders"
  (cd .. && ./down.sh >/dev/null 2>&1 || true)
  (cd .. && FOUNDING_PRINCIPALS="$founders" ./up.sh)
  node "$BUNDLE" setup --state "$STATE" --lb "$LB" --doh "$DOH" --dream "$DREAM" --run-token "$(cat "$SECRETS/run-token")"
  echo "setup done. Start the show with ./theater.sh"
  exit 0
fi

[[ -s "$STATE" ]] || { echo "no cast yet: run ./theater.sh setup"; exit 1; }
curl -fsS -m 3 "$LB/v1/healthz" >/dev/null || { echo "cluster is not up: run ./theater.sh setup (or ../up.sh with the same FOUNDING_PRINCIPALS)"; exit 1; }
exec node "$BUNDLE" serve --state "$STATE" --lb "$LB" --dream "$DREAM" --port "$PORT" --page "$HERE/index.html" \
  --run-token "$(cat "$SECRETS/run-token")" --admin "$(cat "$SECRETS/admin-token")"
