#!/usr/bin/env bash
# Stop the cluster (and the dream worker). --purge also deletes volumes (bucket, node state, dream graph), the staged
# bundles and secrets/.
set -euo pipefail
cd "$(dirname "$0")"
if [[ "${1:-}" == "--purge" ]]; then docker compose down -v --remove-orphans; rm -rf stage stage-dream secrets
else docker compose down --remove-orphans; fi
