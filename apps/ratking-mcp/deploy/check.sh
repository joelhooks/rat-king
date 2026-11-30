#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

readonly PLACEHOLDER_PEER=192.0.2.10

fail() {
  printf '{"ok":false,"why":"%s","next":"%s"}\n' "$1" "$2" >&2
  exit 1
}

[[ $# -eq 1 ]] || fail "usage: check.sh <instance unit file>" "pass the unit file you will install, after replacing its placeholders"

unit=$1

[[ -r $unit ]] || fail "the unit file is not readable" "pass the instance copy of ratking-mcp-hosted@.service"

if grep -q "$PLACEHOLDER_PEER" "$unit"; then
  fail "IPAddressAllow still holds the placeholder peer address" "replace it with the mailbox peer's tailnet address"
fi

shellcheck_bin=${SHELLCHECK:-shellcheck}

"$shellcheck_bin" "$here/serve.sh" "$here/check.sh"

root=$(mktemp -d "${TMPDIR:-/var/tmp}/ratking-mcp-unit.XXXXXX")
trap 'rm -r -- "$root"' EXIT

mkdir -p "$root/opt/ratking-mcp" "$root/etc/systemd/system"
cp /usr/bin/true "$root/opt/ratking-mcp/node"
cp "$unit" "$root/etc/systemd/system/ratking-mcp-hosted@.service"

instance=example-agent

systemd-analyze verify --man=no --root="$root" "ratking-mcp-hosted@${instance}.service"

printf '%s\n' '{"ok":true,"checked":["placeholder","shellcheck","systemd-analyze verify"]}'
