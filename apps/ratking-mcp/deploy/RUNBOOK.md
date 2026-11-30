# Hosted Rat King MCP: deploy and operate

This directory holds the deployment artifacts for one hosted identity. The desk moves them into the private infra repository. Every address, hostname and port here is invented: replace them with the private values there, never in this repository.

The desk owns go-live. Code readiness does not authorize minting keys, opening Serve or Funnel, or starting the unit. The security reviewer approves the consent mechanism before anyone can sign in.

In the commands below, `<slug>` is `<project>-<row>` and `<name>` is `<project>/<row>`. `ADMIN` stands for running the admin CLI as the service user:

```sh
sudo -u ratking-mcp /opt/ratking-mcp/node /opt/ratking-mcp/apps/ratking-mcp/bin/ratking-mcp-admin.ts
```

## What runs

- One process per identity, under the template unit `ratking-mcp-hosted@<slug>.service`, as the dedicated no-login user `ratking-mcp`. `/etc/ratking-mcp/<slug>.env` sets `RATKING_MCP_AS=<name>`. The hosted config is `/etc/ratking-mcp/<slug>.json`.
- It listens on loopback only. Tailscale Serve terminates TLS with the node's tailnet certificate on a dedicated HTTPS port (8443) and proxies exactly these paths to the listener: `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/register`, `/authorize`, `/consent`, `/token` and `/revoke`. Nothing else on the port or the host is mapped. The OAuth endpoints have to be reachable along with `/mcp`, because the server is its own authorization server: the issuer is the port's origin, and clients register, authorize and exchange tokens there.
- Grant state (registered clients, grants, revocation tombstones, unused consent codes) lives in `stateDirectory`, mode 0700, files 0600, owned by `ratking-mcp`. Refresh tokens are stored only as SHA-256 hashes. Dynamic registration accepts only public PKCE clients (`token_endpoint_auth_method: none`), so no client secret is ever issued or stored.

## Secrets

Both come from the secret store's owner as systemd credentials. Neither goes in an env file or the repository.

| Credential slot | File | Holds |
| --- | --- | --- |
| `rat_king_script_<slug>_identity` | `/etc/ratking-mcp/<slug>.identity` | The identity key the server signs with. |
| `ratking_mcp_signing_key` | `/etc/ratking-mcp/<slug>.signing.key` | The HMAC key for access tokens: at least 32 random characters, one per identity. Rotating it signs out every client at its next request. Refresh tokens rotated within the last 60 seconds can't be retried after a rotation, but clients recover through a normal refresh. |

## Mint the identity key server-side

Mint the key on the operator host, never on the client's computer:

1. Inspect first. If the name still has a registered DID, ask the mailbox owner how an existing name takes a new key. There is no automatic key rotation, and this runbook doesn't invent that step.
2. Mint and register through the operator CLI, as for any script identity (`stacks/nest/FLEET-OPS.md`, "Provision a script identity"):

   ```sh
   nest.sh provision --agent <slug> \
     --did <template DID for <project>.<row>> \
     --secret rat_king_script_<slug>_identity
   ```

   The printed DID must equal the template applied to `<project>.<row>`.

3. The secret store's owner places the key at `/etc/ratking-mcp/<slug>.identity`, root-owned 0600. systemd hands it to the unit as a credential. Copy it over stdin only, never through argv, a file in a shared place or a log.
4. The secret store's owner retires any old key copy if one survives anywhere.

## Install

1. Create the user: `useradd --system --home-dir /var/lib/ratking-mcp --shell /usr/bin/nologin ratking-mcp`.
2. Install the approved checkout at `/opt/ratking-mcp` with `corepack pnpm install --frozen-lockfile`.
3. Install the pinned Node as `/opt/ratking-mcp/node`, root-owned 0755. On a mise host, copy the binary mise resolves for the checkout: `install -m 0755 "$(cd /opt/ratking-mcp && mise which node)" /opt/ratking-mcp/node`. The unit can't run the mise path directly: systemd forbids a variable as the program to run, and `ProtectHome=yes` hides `/home` from the service. Repeat this step when the repository's Node pin changes.
4. Write `/etc/ratking-mcp/<slug>.json` from `hosted.example.json` (mode 0640, group `ratking-mcp`, so the admin CLI can read it), `/etc/ratking-mcp/<slug>.env`, and `/etc/ratking-mcp/ratking.json` as the client config for this host's mailbox. Set `stateDirectory` to `/var/lib/ratking-mcp/<slug>/grants`, inside the unit's `StateDirectory`. Set `tailscale` to the absolute path of the tailscale CLI so startup reads back what Serve really exposes.
5. Replace the invented `IPAddressAllow` address in the unit with the mailbox peer's tailnet address. Loopback (`127.0.0.1` and `::1`) stays allowed so Serve can reach the listener. Name resolution needs no extra rule while the host resolves through the loopback stub (`127.0.0.53`, systemd-resolved). If the mailbox URL in `ratking.json` is a name and the host uses another resolver, add that resolver's address too, or use the peer's address in the URL.
6. Run `pnpm --filter @rat-king/ratking-mcp deploy:check`. It runs shellcheck over the scripts and `systemd-analyze verify` over the unit.

## Start

1. `systemctl enable --now ratking-mcp-hosted@<slug>.service`.
2. `serve.sh tailnet /etc/ratking-mcp/<slug>.json`. It reads the listen address from the config, maps the eight paths, then prints one JSON line read back from `tailscale serve status --json`: `{"event":"serve","exposure":"tailnet","paths":[...]}`.
3. Restart the unit once Serve is set, then check its first log line: `{"event":"listen","configuredExposure":"tailnet","exposure":"tailnet","servePaths":[...],...}`. `exposure` is what Serve actually has (`tailnet`, `public`, `unmapped` or `unknown` when the read-back failed). An `exposure` event with `mismatch:FunnelOpenButConfigSaysTailnet` means Funnel is open while the config says tailnet: close it or fix the config.

Going public later is `serve.sh public <config>` plus `"exposure": "public"` in the config, and needs its own approval.

## Consent (proposed; the security reviewer approves before go-live)

There is one resource owner. The authorization page asks for a one-time code:

1. When the resource owner adds the connector, the desk runs `ADMIN consent --config /etc/ratking-mcp/<slug>.json --as <name> --minutes 10`.
2. The desk sends them the code over Rat King with `encrypt: true`.
3. They type it on the approval page. The code works once, for that identity only, and lapses after the given minutes. It is claimed atomically, so two simultaneous submissions can't both use it.
4. Five wrong codes void that approval request only; the owner starts again from the client, and their real code still works. Each source address also gets 10 approval attempts a minute (`consentAttemptsPerMinute`).
5. On success the page returns 200 and navigates to the client's callback itself, so the strict Content-Security-Policy (`form-action 'self'`) holds in every browser.

Why this one: it needs no new credential type, the code travels only over the channel already trusted for their identity, it can't be replayed, and a guess is bounded (60 bits of code, five tries per request, rate-limited per source). A passkey would be stronger at the device level but needs WebAuthn registration and a recovery story first.

## Redirect URIs

`redirectUriAllowlist` holds exact URIs. Dynamic registration and authorization both refuse anything else. Cursor's callback, `https://www.cursor.com/agents/mcp/oauth/callback`, comes from an unofficial forum guide. The server logs what each live client actually sends (`"event":"register"` and `"event":"authorize"` with `redirectUris` and `redirectUri`). Record the first live value and correct the allowlist to match.

## Health probe

The host's alarm runs the probe once per cycle. It follows the client's real path against the public URL: protected resource metadata, authorization server metadata, a refresh-token exchange as the probe-only client `ratking-probe`, an MCP `initialize`, a `pending` call, and a session `DELETE` so no session is left behind.

1. Mint the probe grant once. The token is written to a new 0600 file, never printed:

   ```sh
   ADMIN probe-grant --config /etc/ratking-mcp/<slug>.json --as <name> --days 365 --out /var/lib/ratking-mcp/<slug>/probe.token
   ```

   Move the file's contents into the secret store for the probe, then delete the file.

2. Each cycle:

   ```sh
   RATKING_MCP_PROBE_REFRESH=<leased> node bin/ratking-mcp-probe.ts --url https://mcp.example.invalid:8443
   ```

   It prints one JSON line: `{"ok":true,"latencyMs":...,"pending":N}` and exits 0, `{"ok":false,"step":"...","reason":"..."}` and exits 1, or a usage line and exits 2. Alarm the owning desk on a non-zero exit or no output.

Probe refresh tokens don't rotate. Probe access tokens can call only `pending` and `whoami`; they can't list, read, subscribe to or unsubscribe from the inbox.

## Sessions

A session closes after 30 minutes with no request and no open event stream (`sessionIdleSeconds`). Each grant keeps at most 8 sessions (`sessionsPerGrant`); opening another closes its least recently used one. Housekeeping runs every minute and also drops expired authorization codes and approval requests.

## Revoke and rotate

Revocation takes effect at the next request. Every request checks that its grant is still live, and live push sessions on a revoked grant close at the next inbox change.

```sh
ADMIN grants --config /etc/ratking-mcp/<slug>.json
ADMIN revoke --config /etc/ratking-mcp/<slug>.json --grant <id>
ADMIN revoke --config /etc/ratking-mcp/<slug>.json --client <client-id>
ADMIN revoke --config /etc/ratking-mcp/<slug>.json --all
```

The admin CLI refuses to run unless its uid owns the state directory, so files it writes stay readable by the service.

Refresh tokens rotate on every use. A client that lost the response can retry with the same old token for 60 seconds and gets the same new refresh token back. After that, presenting any earlier token is a replay and revokes the whole grant. A token that was never issued is simply refused and changes nothing. `/revoke` always answers 200, as RFC 7009 requires, but revokes only for a token that matches the grant's live or earlier refresh token, or a valid access token, of the calling client.

## Logs

One JSON line per event on stderr, read through the journal. Client and grant ids appear as 12-character SHA-256 prefixes (`client`, `grant`); `ADMIN grants` prints each grant's `grantRef` and `clientRef` to match them.

- `tool` and `resource`: client, grant, tool or resource, outcome, latency and message ids.
- `auth`, `limit`, `http`: refusals and handler failures.
- `register`, `authorize`, `consent`, `revoke`, `subscribe`, `notify`, `session`: OAuth, push and session events.

Lines never carry message bodies, summaries, tokens, codes or keys.

## Rollback

`serve.sh tailnet /etc/ratking-mcp/<slug>.json --off`, then `systemctl disable --now ratking-mcp-hosted@<slug>.service`. Keep the state directory: it holds the revocation tombstones. Revoking `--all` before rollback makes sure no token outlives it.
