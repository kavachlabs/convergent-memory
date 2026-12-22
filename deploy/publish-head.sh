#!/usr/bin/env bash
# Pull-based tree-head publication (the git / static-file option; see README "Publishing tree heads").
# Fetches the signed head and, if the log grew, a consistency proof from the last published head; refuses to
# publish if the log key changed or the proof does not verify (node >= 22 and this repo: the verifier is bundled from @cm/shared). Writes
#   $OUT/heads/<tree_size>.json, $OUT/latest.json and (if any) $OUT/consistency/<from>-<to>.json
# then commits in $OUT if it is a git checkout. Run daily from cron / a systemd timer / CI.
#   LOG_URL=https://rooms.example.com OUT=/srv/cm-heads deploy/publish-head.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_URL=${LOG_URL:?set LOG_URL to the rooms gateway base URL}
OUT=${OUT:?set OUT to the output directory (a git checkout to commit)}
mkdir -p "$OUT/heads" "$OUT/consistency"
head=$(curl -fsS -m 30 "$LOG_URL/v1/log/head")
proof=""
if [[ -s "$OUT/latest.json" ]]; then
  from=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).tree_size)' "$OUT/latest.json")
  to=$(node -e 'console.log(JSON.parse(process.argv[1]).tree_size)' "$head")
  if (( to > from )); then proof=$(curl -fsS -m 30 "$LOG_URL/v1/log/consistency?from=$from&to=$to"); fi
fi
WORK=$(mktemp -d "${TMPDIR:-/tmp}/cm-head.XXXXXX"); trap 'rm -rf "$WORK"' EXIT
cat > "$WORK/verify.ts" <<'TS'
import { readFileSync, existsSync } from "node:fs";
import { verifyConsistencyProof, verifyTreeHead } from "@cm/shared";
const head = JSON.parse(process.env.HEAD_JSON!);
const prev = existsSync(process.env.PREV!) ? JSON.parse(readFileSync(process.env.PREV!, "utf8")) : null;
const die = (m: string) => { console.error("REFUSED: " + m); process.exit(1); };
if (!(await verifyTreeHead(head, prev?.log_key))) die("bad signature, or the log key changed");
if (prev && head.tree_size < prev.tree_size) die("the log shrank");
if (process.env.PROOF_JSON) {
  const p = JSON.parse(process.env.PROOF_JSON);
  if (p.from_root !== prev.root || p.to_root !== head.root || !(await verifyConsistencyProof(p))) die("inconsistent log (history rewritten)");
} else if (prev && head.tree_size === prev.tree_size && head.root !== prev.root) die("fork: same size, different root");
TS
"$ROOT/packages/server/node_modules/.bin/esbuild" "$WORK/verify.ts" --bundle --platform=node --format=esm --target=node22 \
  --alias:@cm/shared="$ROOT/packages/shared/src/index.ts" --log-level=warning --outfile="$WORK/verify.mjs"
HEAD_JSON="$head" PROOF_JSON="$proof" PREV="$OUT/latest.json" node "$WORK/verify.mjs"
size=$(node -e 'console.log(JSON.parse(process.argv[1]).tree_size)' "$head")
printf '%s\n' "$head" > "$OUT/heads/$size.json"
printf '%s\n' "$head" > "$OUT/latest.json"
[[ -n "$proof" ]] && printf '%s\n' "$proof" > "$OUT/consistency/$from-$size.json"
if git -C "$OUT" rev-parse --git-dir >/dev/null 2>&1; then
  git -C "$OUT" add -A && git -C "$OUT" commit -qm "tree head $size" && echo "committed tree head $size" || echo "nothing new"
else
  echo "wrote tree head $size"
fi
