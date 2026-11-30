import type { KitManifestValue } from "./contract.ts";

const safeUrl = (value: string) => {
  const url = new URL(value);

  if (
    !["http:", "https:"].includes(url.protocol) ||
    !/^[A-Za-z0-9.:/_-]+$/u.test(url.href)
  ) {
    throw new Error("unsafe server URL");
  }

  return url.href.replace(/\/$/u, "");
};

export const bootstrapScript = (server: string, manifest: KitManifestValue) =>
  `#!/bin/sh
set -eu
umask 077
server='${safeUrl(server)}'
kit_sha='${manifest.kit}'
commit='${manifest.commit}'
node_version='${manifest.node.version}'
node_sha='${manifest.node.sha256}'
fail() { printf 'failed: %s: %s\\n' "$1" "$2"; exit 1; }
command -v curl >/dev/null 2>&1 || fail tools 'curl is missing'
command -v sha256sum >/dev/null 2>&1 || fail tools 'sha256sum is missing'
command -v tar >/dev/null 2>&1 || fail tools 'tar is missing'
root="\${GROKBOX_HOME:-$HOME/.local/share/rat-king}"
mkdir -p "$root/kit" "$root/node"
chmod 700 "$root"
fetch() {
  if curl -fsS --max-time 120 -o "$2" "$1" 2>/dev/null; then return 0; fi
  for proxy in "\${http_proxy:-}" "\${HTTP_PROXY:-}" "\${ALL_PROXY:-}" http://127.0.0.1:1055; do
    case "$proxy" in
      http://*) if curl -fsS --max-time 120 --proxy "$proxy" -o "$2" "$1" 2>/dev/null; then return 0; fi ;;
    esac
  done
  return 1
}
pinned() {
  got=$(sha256sum "$1" | cut -d ' ' -f 1)
  [ "$got" = "$2" ]
}
unpack() {
  step=$1; url=$2; sha=$3; dest=$4; strip=$5
  work=$(mktemp -d "$root/.fetch.XXXXXXXX")
  fetch "$url" "$work/archive" || { rm -rf "$work"; fail "$step" "cannot fetch $url"; }
  pinned "$work/archive" "$sha" || { rm -rf "$work"; fail "$step" "sha256 mismatch; refusing a tampered download"; }
  mkdir "$work/tree"
  tar -xzf "$work/archive" -C "$work/tree" --strip-components="$strip" || { rm -rf "$work"; fail "$step" 'cannot unpack'; }
  rm -rf "$dest"
  mv "$work/tree" "$dest"
  cp "$work/archive" "$dest.archive"
  rm -rf "$work"
}
kit="$root/kit/$kit_sha"
if [ ! -f "$kit.archive" ] || ! pinned "$kit.archive" "$kit_sha" || [ ! -f "$kit/box.mjs" ]; then
  unpack kit "$server/kit/$kit_sha.tgz" "$kit_sha" "$kit" 0
fi
node_bin=$(command -v node 2>/dev/null || true)
if [ -z "$node_bin" ] || [ "$("$node_bin" -p process.version 2>/dev/null)" != "v$node_version" ]; then
  node_dir="$root/node/v$node_version"
  if [ ! -x "$node_dir/bin/node" ] || [ ! -f "$node_dir.archive" ] || ! pinned "$node_dir.archive" "$node_sha"; then
    [ "$(uname -m)" = x86_64 ] || fail node "need node v$node_version on $(uname -m)"
    unpack node "$server/node/$node_sha.tar.gz" "$node_sha" "$node_dir" 1
  fi
  node_bin="$node_dir/bin/node"
fi
exec "$node_bin" "$kit/box.mjs" rebuild --server "$server" --kit "$kit" --node "$node_bin" --commit "$commit"
`;
