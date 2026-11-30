#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

shellcheck_bin=${SHELLCHECK:-shellcheck}

"$shellcheck_bin" "$here/serve.sh" "$here/check.sh"

root=$(mktemp -d "${TMPDIR:-/var/tmp}/ratking-mcp-unit.XXXXXX")
trap 'rm -r -- "$root"' EXIT

mkdir -p "$root/opt/ratking-mcp" "$root/etc/systemd/system"
cp /usr/bin/true "$root/opt/ratking-mcp/node"
cp "$here/ratking-mcp-hosted@.service" "$root/etc/systemd/system/"

instance=example-agent

systemd-analyze verify --man=no --root="$root" "ratking-mcp-hosted@${instance}.service"

printf '%s\n' '{"ok":true,"checked":["shellcheck","systemd-analyze verify"]}'
