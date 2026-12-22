#!/usr/bin/env bash
# Generate a cluster key (>= 32 bytes) into ./secrets/cluster-key. Refuses to overwrite unless --force.
# Production: put the key in your secret store (Vault, SSM, sops, k8s Secret) instead; this is for local use.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p secrets
if [[ -s secrets/cluster-key && "${1:-}" != "--force" ]]; then echo "secrets/cluster-key exists (use --force)"; exit 0; fi
umask 077
openssl rand -hex 32 | tr -d '\n' > secrets/cluster-key
chmod 644 secrets/cluster-key   # local only: the container runs as uid 65532 and must read the bind mount
echo "wrote secrets/cluster-key ($(wc -c < secrets/cluster-key) bytes)"
