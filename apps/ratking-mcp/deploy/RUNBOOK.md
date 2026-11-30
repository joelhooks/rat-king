# Hosted Rat King MCP: deploy and operate

This directory holds the deployment artifacts for one hosted identity. The desk moves them into the private infra repository. Every address, hostname and port here is invented: replace them with the private values there, never in this repository.

The desk owns go-live. Code readiness does not authorize minting keys, opening Serve or Funnel, or starting the unit. The security reviewer approves the consent mechanism before anyone can sign in.

## What runs

- One process per identity, under the template unit `ratking-mcp-hosted@<project>-<row>.service`, as the dedicated no-login user `ratking-mcp`. The instance name is the identity's slug. `/etc/ratking-mcp/<project>-<row>.env` sets `RATKING_MCP_AS=<project>/<row>`, and the hosted config is `/etc/ratking-mcp/<project>-<row>.json`.
- It listens on loopback only. Tailscale Serve terminates TLS with the node's tailnet certificate and proxies a dedicated HTTPS port (8443) to it. `serve.sh tailnet <port>` sets that up; `serve.sh public <port>` uses Funnel instead. That is the only change needed to go public; also set `"exposure": "public"` in the config so startup logs say so.
- Discovery lives at the root of that port: `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/register`, `/authorize`, `/consent`, `/token`, `/revoke` and `/mcp`. Nothing else on the host is mapped.
- Grant state (registered clients, grants, revocation tombstones, unused consent codes) lives in `stateDirectory`, mode 0700, files 0600. Refresh tokens are stored as SHA-256 hashes. Secrets issued to confidential clients through dynamic registration are stored there as issued, because the SDK compares them as plaintext; public PKCE clients have none.

## Secrets

Both come from the secret store's owner as systemd credentials. Neither goes in an env file or the repository.

| Credential slot | Holds |
| --- | --- |
| `rat_king_script_<project>-<row>_identity` | The identity key the server signs with. |
| `ratking_mcp_signing_key` | The HMAC key for access tokens: at least 32 random characters. Rotating it signs out every client at its next request; refresh tokens survive, so clients recover without new consent. |

## Mint the identity key server-side

Mint the key on the operator host, never on the client's computer:

1. Inspect first. If the name still has a registered DID, ask the mailbox owner how an existing name takes a new key. There is no automatic key rotation, and this runbook doesn't invent that step.
2. Mint and register through the operator CLI, as for any script identity (`stacks/nest/FLEET-OPS.md`, "Provision a script identity"):

   ```sh
   nest.sh provision --agent <project>-<row> \
     --did <template DID for <project>.<row>> \
     --secret rat_king_script_<project>-<row>_identity
   ```

   The printed DID must equal the template applied to `<project>.<row>`.

3. The secret store's owner places the key at `/etc/ratking-mcp/<project>-<row>.identity`, root-owned 0600. systemd hands it to the unit as a credential. Copy it over stdin only, never through argv, a file in a shared place or a log.
4. The secret store's owner retires any old key copy if one survives anywhere.

## Start

1. Create the user: `useradd --system --home-dir /var/lib/ratking-mcp --shell /usr/bin/nologin ratking-mcp`.
2. Install the approved checkout at `/opt/ratking-mcp` with `corepack pnpm install --frozen-lockfile`.
3. Write `/etc/ratking-mcp/<project>-<row>.json` from `hosted.example.json`, the `.env` file above, and `/etc/ratking-mcp/ratking.json` as the client config for this host's mailbox.
4. Replace the invented `IPAddressAllow` address in the unit with the mailbox peer's tailnet address. Loopback stays allowed so Serve can reach the listener.
5. `systemctl enable --now ratking-mcp-hosted@<project>-<row>.service`, then `serve.sh tailnet 18790`.
6. Check the first log line: `{"event":"listen","exposure":"tailnet","identity":"<project>/<row>",...}`.

## Consent (proposed; the security reviewer approves before go-live)

There is one resource owner. The authorization page asks for a one-time code:

1. When the resource owner adds the connector, the desk runs:

   ```sh
   node bin/ratking-mcp-admin.ts consent --config /etc/ratking-mcp/<project>-<row>.json --as <project>/<row> --minutes 10
   ```

2. The desk sends them the code over Rat King with `encrypt: true`.
3. They type it on the approval page. The code works once, for that identity only, and lapses after 10 minutes. Five wrong codes void every outstanding code.

Why this one: it needs no new credential type, the code travels only over the channel already trusted for their identity, it can't be replayed, and a guess is bounded (60 bits of code, five tries). A passkey would be stronger at the device level but needs WebAuthn registration and a recovery story first.

## Redirect URIs

`redirectUriAllowlist` holds exact URIs. Dynamic registration and authorization both refuse anything else. Cursor's callback, `https://www.cursor.com/agents/mcp/oauth/callback`, comes from an unofficial forum guide. The server logs what each live client actually sends (`"event":"register"` and `"event":"authorize"` with `redirectUris` and `redirectUri`). Record the first live value and correct the allowlist to match.

## Health probe

The host's alarm runs the probe once per cycle. It follows the client's real path against the public URL: protected resource metadata, authorization server metadata, a refresh-token exchange as the probe-only client `ratking-probe`, then an MCP `initialize` and a `pending` call.

1. Mint the probe grant once and store the token in the secret store:

   ```sh
   node bin/ratking-mcp-admin.ts probe-grant --config /etc/ratking-mcp/<project>-<row>.json --as <project>/<row> --days 365
   ```

2. Each cycle:

   ```sh
   RATKING_MCP_PROBE_REFRESH=<leased> node bin/ratking-mcp-probe.ts --url https://mcp.example.invalid:8443
   ```

   It prints one JSON line: `{"ok":true,"latencyMs":...,"pending":N}` and exits 0, or `{"ok":false,"step":"...","reason":"..."}` and exits 1. Alarm the owning desk on exit 1 or no output.

Probe refresh tokens don't rotate. Probe access tokens can call only `pending` and `whoami`.

## Revoke and rotate

Revocation takes effect at the next request. Every request checks that its grant is still live, and live push sessions on a revoked grant close at the next inbox change.

```sh
node bin/ratking-mcp-admin.ts grants --config /etc/ratking-mcp/<project>-<row>.json
node bin/ratking-mcp-admin.ts revoke --config /etc/ratking-mcp/<project>-<row>.json --grant <id>
node bin/ratking-mcp-admin.ts revoke --config /etc/ratking-mcp/<project>-<row>.json --client <client-id>
node bin/ratking-mcp-admin.ts revoke --config /etc/ratking-mcp/<project>-<row>.json --all
```

Replaying a rotated refresh token revokes its whole grant.

## Logs

One JSON line per event on stderr, read through the journal:

- `tool`: client, grant, tool, outcome, latency and message ids.
- `auth`, `limit`, `http`: refusals.
- `register`, `authorize`, `consent`, `subscribe`, `notify`: OAuth and push events.

Lines never carry message bodies, summaries, tokens, codes or keys.

## Rollback

`serve.sh tailnet 18790 --off`, then `systemctl disable --now ratking-mcp-hosted@<project>-<row>.service`. Keep the state directory: it holds the revocation tombstones. Revoking `--all` before rollback makes sure no token outlives it.
