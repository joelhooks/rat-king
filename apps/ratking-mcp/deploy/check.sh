#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

readonly PLACEHOLDER_PEER=192.0.2.10

fail() {
  printf '{"ok":false,"why":"%s","next":"%s"}\n' "$1" "$2" >&2
  exit 1
}

[[ $# -eq 4 ]] || fail "usage: check.sh <unit> <slug> <client.json> <hosted.json>" "pass the unit and both configs you will install"

unit=$1
instance=$2
client=$3
hosted=$4

[[ $instance =~ ^[a-z0-9][a-z0-9._-]*$ ]] || fail "invalid instance slug" "use the identity slug from the unit name"

[[ -r $unit ]] || fail "the unit file is not readable" "pass the instance copy of ratking-mcp-hosted@.service"

if grep -Fq "$PLACEHOLDER_PEER" "$unit"; then
  fail "IPAddressAllow still holds the placeholder peer address" "replace it with the mailbox peer's tailnet address"
fi

command -v jq >/dev/null || fail "jq is required to check write paths" "install jq and retry"

for line in 'StateDirectory=ratking-mcp/%i' 'Environment=HOME=/var/lib/ratking-mcp/%i' 'WorkingDirectory=/var/lib/ratking-mcp/%i' 'ReadWritePaths=/var/lib/ratking-mcp/%i' 'Environment=RATKING_CONFIG=/etc/ratking-mcp/%i.client.json'; do
  grep -Fxq "$line" "$unit" || fail "the unit does not declare the per-instance write root and config" "keep the template state, working directory, HOME and client config directives"
done

state=$(jq -er '.state | strings' "$client") || fail "client state is required" "set state to an absolute path in the instance directory"
directory=$(jq -er '.directory // (.state + "/directory.json") | strings' "$client") || fail "client directory is invalid" "omit directory or set an absolute path in the instance directory"
grants=$(jq -er '.stateDirectory | strings' "$hosted") || fail "hosted grant state is required" "set stateDirectory to an absolute path in the instance directory"

write_root="/var/lib/ratking-mcp/$instance"

for candidate in "$state" "$directory" "$grants"; do
  [[ $candidate == /* ]] || fail "relative write path" "use absolute paths under the unit's instance directory"
  resolved=$(realpath -m -- "$candidate")
  [[ $resolved == "$write_root/"* ]] || fail "a state, directory or grant path escapes the writable instance directory" "keep all client and hosted writes under the unit's instance directory"
done

shellcheck_bin=${SHELLCHECK:-shellcheck}

"$shellcheck_bin" "$here/serve.sh" "$here/check.sh"

root=$(mktemp -d "${TMPDIR:-/var/tmp}/ratking-mcp-unit.XXXXXX")
trap 'rm -r -- "$root"' EXIT

mkdir -p "$root/opt/ratking-mcp" "$root/etc/systemd/system"
cp /usr/bin/true "$root/opt/ratking-mcp/node"
cp "$unit" "$root/etc/systemd/system/ratking-mcp-hosted@.service"

systemd-analyze verify --man=no --root="$root" "ratking-mcp-hosted@${instance}.service"

printf '%s\n' '{"ok":true,"checked":["placeholder","write paths","shellcheck","systemd-analyze verify"]}'
