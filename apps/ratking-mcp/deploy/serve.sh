#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' "usage: serve.sh <tailnet|public> <local-port> [--off]" >&2
  exit 2
}

[[ $# -ge 2 ]] || usage

exposure=$1
port=$2
mode=${3:-on}

[[ $port =~ ^[0-9]+$ ]] || usage

case $exposure in
  tailnet) verb=serve ;;
  public) verb=funnel ;;
  *) usage ;;
esac

if [[ $mode == --off ]]; then
  tailscale "$verb" --https=8443 off
  exit 0
fi

[[ $mode == on ]] || usage

tailscale "$verb" --bg --https=8443 "http://127.0.0.1:${port}"

tailscale "$verb" status
