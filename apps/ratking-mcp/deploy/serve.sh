#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

node=${RATKING_MCP_NODE:-/opt/ratking-mcp/node}

readonly PATHS=(
  /mcp
  /.well-known/oauth-protected-resource/mcp
  /.well-known/oauth-authorization-server
  /register
  /authorize
  /consent
  /token
  /revoke
)

usage() {
  printf '%s\n' "usage: serve.sh <tailnet|public> <hosted.json> [--off]" >&2
  exit 2
}

[[ $# -ge 2 && $# -le 3 ]] || usage

exposure=$1
config=$2
mode=${3:-on}

case $exposure in
  tailnet) verb=serve ;;
  public) verb=funnel ;;
  *) usage ;;
esac

[[ $mode == on || $mode == --off ]] || usage

command -v jq >/dev/null || {
  printf '%s\n' '{"failed":"Dependency","why":"jq is required to read listen.port from the hosted config","next":"install jq"}' >&2
  exit 1
}

[[ -r $config ]] || {
  printf '%s\n' '{"failed":"Config","why":"the hosted config is not readable","next":"pass the instance hosted.json"}' >&2
  exit 1
}

port=$(jq -er '.listen.port | select(type == "number" and . > 0 and . < 65536)' "$config") || {
  printf '%s\n' '{"failed":"Config","why":"listen.port is missing or not a port number","next":"set listen.port in the hosted config"}' >&2
  exit 1
}

host=$(jq -er '.listen.host | strings' "$config")

if [[ $host == *:* && $host != \[* ]]; then
  host="[$host]"
fi

public_url=$(jq -er '.publicUrl | strings' "$config")
https_port=$("$node" -e 'const url = new URL(process.argv[1]); if (url.protocol !== "https:" || url.href !== url.origin + "/") process.exit(2); console.log(url.port || "443")' -- "$public_url")

tailscale=$(jq -er '.tailscale | strings | select(startswith("/"))' "$config")

for path in "${PATHS[@]}"; do
  if [[ $mode == --off ]]; then
    "$tailscale" "$verb" --https="$https_port" --set-path="$path" off
  else
    "$tailscale" "$verb" --bg --https="$https_port" --set-path="$path" "http://${host}:${port}${path}"
  fi
done

"$node" "$here/../bin/ratking-mcp-exposure.ts" --config "$config"
