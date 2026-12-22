#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${1:?pass the scratch directory}" "${REPLICA_FILER:?set host:port}"
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
root=$1
export REPLICA_SCRATCH=$root/cache REPLICA_INVENTORY=$root/inventory.json
export RCLONE_CONFIG_SOURCE_NO_CHECK_BUCKET=true RCLONE_CONFIG_TARGET_NO_CHECK_BUCKET=true

stop() {
  echo "RAW_STOP $1 (keep the scratch directory and inspect it)"
  exit 1
}

scope="AuthTokens:$(tr -d - < "$root/id")"
before=$(< "$REPLICA_SCRATCH/resume-ns")

set +e
timeout "${TAIL_SECONDS:-20}" weed filer.meta.tail "-filer=$REPLICA_FILER" \
  "-pathPrefix=/buckets/faux-cells/cells/$scope/" "-timeAgo=${OVERLAP:-6h}" 2> /dev/null |
  tee "$root/raw-events" | node stacks/cf/feed.ts tail > "$root/raw-log" 2>&1
codes=("${PIPESTATUS[@]}")
set -e

[[ ${codes[0]} == 124 ]] || stop "the filer tail ended early with ${codes[0]}"
[[ ${codes[2]} == 0 ]] || stop "the relay exited ${codes[2]}"
seen=$(grep -c '"tsNs"' "$root/raw-events" || true)
((seen >= 2)) || stop 'fewer than two events were seen'
grep -Eq '^\{$' "$root/raw-events" || stop 'the events were not indented'

if grep -Eq 'REPLICA_(PUBLISHED|IMAGE|HELD|REBUILD|EPOCH)' "$root/raw-log"; then
  stop 'the relay did work on a replay'
fi

[[ -z $(ls -A "$REPLICA_SCRATCH/held") ]] || stop 'a cell is held'
after=$(< "$REPLICA_SCRATCH/resume-ns")
[[ ${#after} == "${#before}" && ! $after < $before ]] || stop 'the cursor went back'
echo "RAW_PIPE_PASS events=$seen cursor=$after"
