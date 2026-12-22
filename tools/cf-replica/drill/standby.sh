#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."

stop() {
  echo "STANDBY_STOP $1" >&2
  exit 1
}

case "${1:-}" in
  plan | deploy) ;;
  *) stop 'usage: standby.sh plan | deploy <inspected commit> <inspected plan digest>' ;;
esac

: "${CLOUDFLARE_ACCOUNT_ID:?inject the account}"
node tools/cf-replica/drill/cli.ts credential || stop 'inject the deploy credential'
[[ -z $(git status --porcelain) ]] || stop 'use a clean, reviewed checkout'

root=$HOME/.local/state/rat-king-cf-replica
export RAT_KING_STATE_DIR=$root/state
mkdir -p "$RAT_KING_STATE_DIR"
for dir in "$root" "$RAT_KING_STATE_DIR"; do
  [[ $(stat -c '%a:%u' "$dir") == "700:$UID" ]] || stop 'the state directory must be private'
done
exec 9> "$root/writer.lock"
flock -n 9 || stop 'another plan or deploy is running'

export ALCHEMY_TELEMETRY_DISABLED=1 RAT_KING_CF_OFFLINE_PLAN=false RAT_KING_CF_PLAN_APPROVED=true
unset RAT_KING_CF_DEPLOY_APPROVED
RAT_KING_COMMIT=$(git rev-parse HEAD)
export RAT_KING_COMMIT RAT_KING_VERSION="replica-${RAT_KING_COMMIT:0:12}"

if [[ ! -e $root/fixture.cred ]]; then
  [[ $1 == plan && ! -e $root/candidate && -z $(ls -A "$RAT_KING_STATE_DIR") ]] ||
    stop 'the encrypted fixture is missing: recover it, a new one would replace live identities'
  env -i HOME="$HOME" PATH="$PATH" node tools/cf-replica/drill/cli.ts fixture |
    systemd-creds encrypt --user --name=rat-king-replica-fixture - "$root/fixture.new"
  mv "$root/fixture.new" "$root/fixture.cred"
fi

RAT_KING_REPLICA_FIXTURE=$(systemd-creds decrypt --user --name=rat-king-replica-fixture "$root/fixture.cred" -)
export RAT_KING_REPLICA_FIXTURE
fingerprint=$(printf '%s\0%s\0%s' "$RAT_KING_COMMIT" "$CLOUDFLARE_ACCOUNT_ID" "$RAT_KING_REPLICA_FIXTURE" | sha256sum)

if [[ $1 == plan ]]; then
  : > "$root/candidate"
  node stacks/cf/cli.ts plan standby
  printf '%s\n' "$fingerprint" > "$root/candidate"
  echo "STANDBY_PLAN $RAT_KING_COMMIT"
  exit 0
fi

[[ ${2:-} == "$RAT_KING_COMMIT" && ${3:-} =~ ^[a-f0-9]{64}$ ]] ||
  stop 'pass this commit and the digest of the plan you inspected'
[[ $(< "$RAT_KING_STATE_DIR/replica-plan.sha256") == "$3" && $(< "$root/candidate") == "$fingerprint" ]] ||
  stop 'the plan, commit, account or fixture changed: plan and inspect again'
: > "$root/candidate"
RAT_KING_CF_REVIEWED_PLAN=$3 RAT_KING_CF_DEPLOY_APPROVED=true node stacks/cf/cli.ts deploy standby
