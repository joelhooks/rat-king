#!/usr/bin/env bash
set -euo pipefail
export GIT_TERMINAL_PROMPT=0
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REFRESH=false
case "${1:-}" in
  --refresh) REFRESH=true ;;
  '') ;;
  -h|--help) echo 'Usage: scripts/vendor-agent-sources.sh [--refresh]'; exit 0 ;;
  *) echo 'Unknown argument' >&2; exit 1 ;;
esac
pin() {
  node -p "require('${ROOT}/package.json').devDependencies['$1']"
}
clone_source() {
  local owner="$1" repo="$2" ref="$3" dest="${ROOT}/.agent_sources/github.com/$1/$2"
  local status wanted commit
  if [[ -d "$dest/.git" ]]; then
    status="$(git -C "$dest" status --porcelain)" || { echo 'cannot inspect mirror'; return 1; }
    if [[ -n "$status" ]]; then
      echo 'refusing to replace modified mirror'
      return 1
    fi
    if [[ "$REFRESH" != true ]]; then
      wanted="$(git -C "$dest" rev-parse "refs/tags/${ref}^{commit}")" || { echo 'missing tag; pass --refresh'; return 1; }
      commit="$(git -C "$dest" rev-parse HEAD)" || { echo 'cannot read HEAD'; return 1; }
      if [[ "$wanted" != "$commit" ]]; then
        echo 'mirror ref mismatch; pass --refresh'
        return 1
      fi
      return 0
    fi
    git -C "$dest" fetch --quiet --depth 1 origin "refs/tags/${ref}:refs/tags/${ref}" || { echo 'fetch failed'; return 1; }
  elif [[ -e "$dest" ]]; then
    echo 'refusing to overwrite a non-mirror directory'
    return 1
  else
    mkdir -p "$(dirname "$dest")" || return 1
    git clone --quiet --depth 1 --branch "$ref" "https://github.com/${owner}/${repo}.git" "$dest" || { echo 'clone failed'; return 1; }
  fi
  git -C "$dest" checkout --quiet --detach "refs/tags/$ref" || { echo 'checkout failed'; return 1; }
  commit="$(git -C "$dest" rev-parse HEAD)" || return 1
  if ! grep -qxF '.agent-source.json' "$dest/.git/info/exclude"; then
    printf '\n.agent-source.json\n' >> "$dest/.git/info/exclude" || return 1
  fi
  printf '{"type":"github-repo-source","owner":"%s","repo":"%s","remote":"https://github.com/%s/%s.git","ref":"%s","commit":"%s","addedAt":"%s","note":"Pinned reference-only source mirror."}\n' "$owner" "$repo" "$owner" "$repo" "$ref" "$commit" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$dest/.agent-source.json" || return 1
  printf '%s @ %s (%s)\n' "$owner/$repo" "$ref" "$commit"
}
mirror() {
  local result
  if result="$(clone_source "$@" 2>/dev/null)"; then
    if [[ -n "$result" ]]; then printf '%s\n' "$result"; fi
  else
    printf 'Skipped %s/%s @ %s: %s\n' "$1" "$2" "$3" "${result:-cannot prepare mirror}" >&2
  fi
}
mirror Effect-TS effect "effect@$(pin effect)"
mirror statelyai xstate "xstate@$(pin xstate)"
mirror alchemy-run alchemy "v$(pin alchemy)"
mirror denoland celld v0.6.1
mirror nicobailon pi-intercom v0.15.0
printf 'Source mirror pass complete. Reference only; never runtime dependencies.\n'
