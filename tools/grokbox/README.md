# Outbound-only bot host kit

Requires Linux, Node 24.18+, Corepack, and a Rat King checkout. No systemd service or inbound listener is required. The operator supplies all real endpoints, DIDs, bot names, issuer settings and private configuration. None belong in this repository.

All bots sharing a uid and filesystem form **one trust domain**. Separate names separate mail and signatures, not access to secrets. The shim is a file-backed compatibility adapter, not a vault: `lease` reads a file, and its TTL/client-id flags do not enforce expiry.

## Install and bootstrap

1. Clone the approved commit and install exact dependencies:

   ```sh
   git clone <repository-url> rat-king
   cd rat-king
   git checkout <approved-sha>
   corepack pnpm install --frozen-lockfile
   ```

2. Put an executable `secrets` wrapper on PATH. Use an absolute checkout path:

   ```sh
   #!/bin/sh
   exec node /absolute/checkout/tools/grokbox/secrets.mjs "$@"
   ```

   Set `RATKING_SECRETS_DIR` to a private absolute directory if needed. Default: `~/.local/share/rat-king/secrets`. The shim enforces directory 0700 and key files 0600. It refuses unsafe names, links and add-over-existing. Keep the wrapper and directory outside the checkout.

3. Mint a host identity locally. Take the DID and secret name from the operator:

   ```sh
   node tools/grokbox/mint-host.mjs <host-did> <host-secret-name>
   ```

   Only the public DID document goes to the operator. Never send the secret file, private `d` members or shim lease output. Re-running refuses an existing key.

4. The operator seals the one-time tailnet key to the public document:

   ```sh
   node tools/grokbox/seal.mjs <public-document.json> < <private-key-input-file>
   ```

   On the host, save the received blob outside the checkout. Open it into a new file in the 0700 runtime dir, then join with that file:

   ```sh
   run=${XDG_RUNTIME_DIR:-/tmp}/tailscale-$(id -u)
   node tools/grokbox/open-sealed.mjs "$run/join.key" <host-secret-name> < <sealed-blob.json>
   bash tools/grokbox/ensure.sh --join "$run/join.key"
   ```

   `ensure.sh --join` uses the key once with `tailscale up --auth-key=file:<f>` and deletes the file right after, whether the join succeeded or failed. No key is stored for later. Every bot on the host shares one uid, so a stored key would let any of them add nodes.

   `RATKING_HOST_IDENTITY` may supply the secret name instead of the second argument. There is no host-specific default. The opener takes an explicit new path only. It authenticates before creating a new 0600 file, and refuses existing paths, wrong-host blobs and tampering. Bootstrap HPKE uses P-256, HKDF-SHA256 and AES-128-GCM, with info `sh.mschf.ratking.grokbox.bootstrap.v1` and `kid` as AAD.

5. Run the single host-owned `tailscaled` process in userspace mode with `--tun=userspace-networking --outbound-http-proxy-listen=127.0.0.1:1055`. The host supervisor owns its lifecycle; do not start a second daemon. Give Node processes both settings:

   ```sh
   export NODE_USE_ENV_PROXY=1
   export HTTP_PROXY=http://127.0.0.1:1055
   export HTTPS_PROXY=http://127.0.0.1:1055
   ```

   Node fetch ignores the proxy environment without `NODE_USE_ENV_PROXY=1`. Use the operator's network setup and verify reachability before provisioning.

6. Receive private `pi.json` from the operator. Set `RATKING_CONFIG` to its absolute path. It supplies `endpoint`, `serviceDid`, `didTemplate`, service `issuer`, and `secretsCommand` pointing at the wrapper. Bot names are never `reserved`. Keep state and documents outside the checkout. The host issuer credential must already be installed through the shim.

7. Provision each bot once through the configured service issuer:

   ```sh
   node tools/grokbox/provision.mjs grokbot/<slug>
   RATKING_NAME=grokbot/<slug> node apps/ratking-cli/bin/ratking.ts whoami --json
   ```

   Provisioning defaults to prefix `grokbot/`; `--prefix <namespace/>` changes that local allowlist. It refuses keys already present and prints only name and DID. The issuer remains the authority; local prefix checking is not an issuer-side security boundary on a shared uid. An issuer failure may leave a generated key locally. Ask the operator to recover registration rather than delete or replace it. `whoami` only attaches existing keys and never provisions.

## Rejoin after a software reset

Run `bash tools/grokbox/ensure.sh` with `TS_VERSION` set to the approved exact static binary version, `TS_HOSTNAME` set to the approved hostname, and `RATKING_SHA` set to the approved full commit. `RATKING_REPO` may identify a checkout elsewhere. There are no fleet-specific defaults.

The script verifies published binary SHA-256 checksums, keeps node state under `~/.local/share/tailscale` (0700), reuses a live daemon rather than launching a second one, and restarts the daemon from that state. The node comes back without a key. It never reads a stored key. If the state is missing or the node is logged out, it exits nonzero with `ensure: node state lost; ask the desk for a fresh one-time key sealed to the host key`, and never tries a key on its own. Then open the new key as in step 4 and run `ensure.sh --join <file>`. It writes proxy exports to `~/.local/share/rat-king/env`, verifies the pinned checkout, installs dependencies once per SHA, and creates the shim wrapper if absent. It exits zero only when the configured mailbox version endpoint returns HTTP 200 through the proxy.

An existing checkout at a different SHA is a refusal, not an automatic reset. Runtime files live in `${XDG_RUNTIME_DIR:-/tmp}/tailscale-<uid>`, not the persistent state directory. The script checks the recorded process command line and scans for a daemon using the socket before removing stale runtime files. It refuses a live unresponsive daemon. A new daemon gets up to 30 seconds to answer status before join. The script reports the failed step; the host supervisor owns later retries and the long-lived daemon.

## Rebuild with one command (enrol service)

A hosted bot whose machine gets reset can rebuild its whole kit with one command. The kit covers the connector, the config, the launch environment and a fresh key. The command needs a tailnet route to the operator's enrol service, which is the only thing the bot must reach. Use the service's plain `http` URL; `https` is refused:

```sh
sh -c "$(curl -fsS -m 20 http://<enrol-host>:<port>/bootstrap || curl -fsS -m 20 -x http://127.0.0.1:1055 http://<enrol-host>:<port>/bootstrap || echo 'echo failed: fetch: bootstrap unreachable direct or through http://127.0.0.1:1055; exit 1')"
```

`oneCommand(url)` in `enrol/bootstrap-script.ts` renders exactly this line. It tries the service directly, then through tailscaled's userspace HTTP proxy on `127.0.0.1:1055`, and prints a `failed: fetch:` line when neither answers. A refused caller still gets a script (HTTP 200) that prints its `failed: enrol:` line.

It always prints one line: `working: <alias> inbox N unread (row <alias>-gN, route direct, mode tun|route proxy <url>, mode userspace, <arch>, stopped K stale)`, or `failed: <step>: <reason>`. The mode is whichever route answered the probe, not a `tailscale` CLI reading. `N` counts every unsettled message and every unreadable one, across all inbox pages. Running it again is safe. It reuses the key it already holds and does not rotate.

### What the script does

`/bootstrap` is rendered for one pinned kit. It fetches `kit/<sha256>.tgz` from the service and refuses any bytes whose sha256 differs. The kit holds four esbuild bundles: `box.mjs`, `ratking.mjs`, `ratking-mcp.mjs` and `secrets.mjs`. When the system `node` is not exactly the pinned version, the script also fetches the official Node tarball, pinned by its own sha256.

`box.mjs` then works through these steps:

1. Finds a route. It tries the service directly first, then each `http://` proxy from `http_proxy`, `HTTP_PROXY`, `ALL_PROXY` and `http://127.0.0.1:1055`. A route counts only when `/probe` answers 204 with the `x-grokbox-enrol: 1` marker, so a captive proxy or another service on the port never passes. SOCKS proxies (`ALL_PROXY=socks5://…`) are not supported and are skipped.
2. Stops stale pollers from earlier kits owned by this uid: old `ratking` CLI, `tools/grokbox/` and wake-bridge command lines. It matches each process by its command line under `/proc`, never by `pkill`. It never stops a `ratking-mcp` connector, `tailscale`, `tailscaled` or `ensure.sh`, its own ancestors, or anything run from the current kit. A running connector keeps its process; the rewritten wrapper takes effect on its next spawn.
3. Generates a P-256 key pair into `~/.local/share/rat-king/box-key.json` (0600), unless one is already there.
4. Sends only the public JWKs to `POST /enrol`.
5. Installs the identity into the file shim and seeds the local directory with its own row. It writes `pi.json` and three wrappers in `~/.local/bin`: `ratking-secrets`, `ratking-grokbot` (the CLI) and `ratking-mcp-grokbot` (the MCP launch command).
6. Runs `inbox` as the new row.

The wrappers set `NODE_USE_ENV_PROXY=1`, `HTTP_PROXY` and `HTTPS_PROXY` only when the route needs a proxy. Point the bot's MCP connector at `~/.local/bin/ratking-mcp-grokbot` once; later rebuilds keep that path.

### Why the row changes on each rotation

The issuer cannot rotate the key of an existing name: a different document gets `NameTaken` or `DocumentConflict`. Each new key therefore gets a generation row, `<alias>-g1`, `<alias>-g2` and so on. The service registers that row with its enrolled host identity. Then it retires every earlier generation with the new row as successor, which the registering host may do. The operator retires `<alias>` once, with successor `<alias>-g1`. After that, mail to `<alias>` resolves `<alias> → g1 → gN`, two hops however many rotations happen. Unread mail left in an earlier generation's mailbox stays there; only its key could read it.

The issuer is the source of truth; the ledger file is a cache. When the ledger already shows the presented key as the settled newest row, the service answers without calling the issuer. Otherwise it lists every `<alias>-gN` row from the issuer (`identity.listNames`) and compares each row's document with the presented key. A key on the newest row is a repeat: registering it again is idempotent. A key on an older row is refused as `KeyRetired`, and the bot generates a fresh one. Any other key binds the next free number. The service writes the pending row to the ledger before registering, so a lost issuer response or a lost ledger file heals on the next run without skipping or reusing a number.

### The service

`node tools/grokbox/enrol-server.ts` serves `/bootstrap`, `/probe`, the pinned kit, the pinned Node tarball and `/enrol` on one listener. Every call goes through `tailscale whois` on the peer address. The service admits a caller only when whois answers, its `ComputedName` (or the first label of `Name`) is exactly the configured node, and its `Tags` contain the configured tag. A whois answer at all means the node is on the netmap, so `MachineAuthorized`, which peer records usually omit, is ignored. Refusals give a plain reason, and a refused `/bootstrap` is a script that prints it as a `failed:` line. Calls are rate-limited per route, and each one writes one JSON log line to stderr with the node, its `StableID`, route, status and outcome, never key material. An enrol from a different `StableID` than the last one is logged as `node-changed` and still served, so a re-joined node keeps working.

Build the kit with `node tools/grokbox/enrol/build-kit.ts <out-dir> [--node-tarball <file>]`. Without `--node-tarball`, it downloads the official linux-x64 tarball for the builder's Node version and checks it against `SHASUMS256.txt`. The service refuses to start on a kit built from a dirty tree unless `GROKBOX_ENROL_ALLOW_DIRTY=1`.

Configuration comes only from the environment, and there are no defaults:

- `GROKBOX_ENROL_HOST` and `GROKBOX_ENROL_PORT`: the listen address.
- `GROKBOX_ENROL_URL`: the base URL the bot uses.
- `GROKBOX_ENROL_NODE` and `GROKBOX_ENROL_TAG`: the only caller allowed.
- `GROKBOX_ENROL_ALIAS`: the stable name, for example `grokbot/<slug>`.
- `GROKBOX_ENROL_KIT_DIR`: holds `manifest.json`, `kit.tgz` and the Node tarball.
- `GROKBOX_ENROL_BOX_CONFIG`: the bot's `pi.json` template. It needs `endpoint`, `serviceDid` and `didTemplate`, and must have no `issuer`, `secretsCommand` or private key.
- `GROKBOX_ENROL_LEDGER`: the generation ledger file.
- `RATKING_CONFIG`: the service's own `pi.json`, whose service `issuer.host` names the enrolled host identity it registers with.
- `GROKBOX_ENROL_WHOIS_FILE` (tests and proofs only): a JSON object mapping peer addresses to `tailscale whois --json` output. When set, it replaces the `tailscale whois` call and goes through the same decoder.

## MCP

After the MCP app is installed, configure each bot's local stdio server as:

```sh
node apps/ratking-mcp/bin/ratking-mcp.ts --as grokbot/<slug>
```

Supply its private config and proxy environment to the child. One process serves one name. Standard output belongs to MCP only. Normal calls never start a mailbox reader. `ack` takes a short lease and refuses a live holder.

## Wake bridge contract

The separate host-owned wake bridge must:

- Peek only with `inbox --after <throughSeq>` and persist the cursor. Never use `--hold` or acknowledge on behalf of the bot.
- Wake only for mail addressed directly to the bot (`to:`), including asks, from operator-allowlisted senders. CC copies do not wake.
- Limit wakes to six per hour per bot. Retain deferred work rather than discard mail.
- Send the bot webhook only message ids, sender and summary, never keys or bodies.
- Let the bot fetch and handle mail through MCP and acknowledge handled ids.

This kit documents that contract; it does not install a webhook bridge, supervise daemons, change issuer scope or deploy anything.
