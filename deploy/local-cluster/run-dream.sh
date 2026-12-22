#!/usr/bin/env bash
# Trigger a dream pass on the local cluster, as the systemd timer / k8s CronJob does in production:
#   ./run-dream.sh [nightly|digest]
set -euo pipefail
cd "$(dirname "$0")"
JOB=${1:-nightly}
DREAM=${DREAM:-http://127.0.0.1:8790}
[[ -s secrets/run-token ]] || { echo "secrets/run-token missing (start the cluster with ./up.sh)"; exit 1; }
curl -fsS -m 300 -X POST -H "authorization: Bearer $(cat secrets/run-token)" "$DREAM/run?job=$JOB"
echo
