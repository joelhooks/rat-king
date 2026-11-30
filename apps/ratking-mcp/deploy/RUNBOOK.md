# Hosted Rat King MCP: deploy and operate

This directory holds the deployment artifacts for one hosted identity. The desk moves them into the private infra repository. Every address, hostname and port here is invented: replace them with the private values there, never in this repository.

The desk owns go-live. Code readiness does not authorize minting keys, opening Serve or Funnel, or starting the unit. The security reviewer approves the consent mechanism before anyone can sign in.

In the commands below, `<slug>` is `<project>-<row>` and `<name>` is `<project>/<row>`. `ADMIN` stands for running the admin CLI as the service user:

```sh
sudo -u ratking-mcp /opt/ratking-mcp/node /opt/ratking-mcp/apps/ratking-mcp/bin/ratking-mcp-admin.ts
```

## What runs

- One process per identity, under the template unit `ratking-mcp-hosted@<slug>.service`, as the dedicated no-login user `ratking-mcp`. `/etc/ratking-mcp/<slug>.env` sets `RATKING_MCP_AS=<name>`. The hosted config is `/etc/ratking-mcp/<slug>.json`.
- It listens on loopback only. Tailscale Serve terminates TLS with the node's tailnet certificate on the dedicated HTTPS port in `publicUrl` (8443 in the example) and proxies exactly these paths to the listener: `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/register`, `/authorize`, `/consent`, `/token` and `/revoke`. Nothing else on the port or the host is mapped. The OAuth endpoints have to be reachable along with `/mcp`, because the server is its own authorization server: the issuer is the port's origin, and clients register, authorize and exchange tokens there.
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
4. Write `/etc/ratking-mcp/<slug>.json` from `hosted.example.json` (mode 0640, group `ratking-mcp`, so the admin CLI can read it), `/etc/ratking-mcp/<slug>.env`, and `/etc/ratking-mcp/<slug>.client.json` for the mailbox client. In the client config, set `state` to `/var/lib/ratking-mcp/<slug>/client`. Omit `directory` to use `client/directory.json` under that same root, or point it to another file within the instance directory. The client keeps sent and received records, reader journals and lease state, cursors, locks, threads, and quarantine under `state`. The unit sets HOME and the working directory to the instance root; issuer scratch, if used, stays in its private `/tmp`. In the hosted config, set `stateDirectory` to `/var/lib/ratking-mcp/<slug>/grants` and `tailscale` to the absolute path of the Tailscale CLI.
5. Replace the invented `IPAddressAllow` address in the unit with the mailbox peer's tailnet address. Loopback (`127.0.0.1` and `::1`) stays allowed so Serve can reach the listener. Name resolution needs no extra rule while the host resolves through the loopback stub (`127.0.0.53`, systemd-resolved). If the mailbox URL in `ratking.json` is a name and the host uses another resolver, add that resolver's address too, or use the peer's address in the URL.
6. Run `pnpm --filter @rat-king/ratking-mcp deploy:check <instance-unit-file> <slug> <client.json> <hosted.json>` on the files you will install. It refuses the example peer address or any writable config path outside the instance's state directory, then runs shellcheck and `systemd-analyze verify`. Keep `rat_king_script_%i_identity` as the credential slot: `%i` is the identity's slug, with the slash replaced by a hyphen.

## Start

1. `systemctl enable --now ratking-mcp-hosted@<slug>.service`.
2. `serve.sh tailnet /etc/ratking-mcp/<slug>.json`. It reads the listen address, HTTPS port and Tailscale executable from the config, maps the eight paths, then prints one JSON line read back from `tailscale serve status --json`: `{"event":"serve","exposure":"tailnet","paths":[...]}`.
3. Restart the unit once Serve is set, then check its first log line: `{"event":"listen","configuredExposure":"tailnet","exposure":"tailnet","servePaths":[...],...}`. `exposure` is what Serve actually has (`tailnet`, `public`, `unmapped` or `unknown` when the read-back failed). An `exposure` event with `mismatch:FunnelOpenButConfigSaysTailnet` means Funnel is open while the config says tailnet: close it or fix the config.

The script and the service use the same read-back matcher. It looks for an HTTPS listener and handlers for the exact host and port in `publicUrl`, including foreground listeners. A matching Funnel entry means `public`. Check the reported paths and exposure on the real host before connecting a client.

Going public later is `serve.sh public <config>` plus `"exposure": "public"` in the config, and needs its own approval.

## Consent (proposed; the security reviewer approves before go-live)

There is one resource owner. The authorization page asks for a one-time code:

1. When the resource owner adds the connector, run `ADMIN clients --config /etc/ratking-mcp/<slug>.json`. Confirm the intended client ID and exact redirect URI. Do not trust the client-supplied name.
2. Run `ADMIN consent --config /etc/ratking-mcp/<slug>.json --as <name> --client <client-id> --minutes 10 --out /var/lib/ratking-mcp/<slug>/consent.code`. Use a new path. The command writes the code to a 0600 file and prints the path, not the code.
3. Send the code, client ID and redirect host to the resource owner over Rat King with `encrypt: true`, then remove the file. The owner checks the ID and redirect host on the page before entering the code. The displayed name is marked unverified.
4. The code works once for that identity and client, and expires after the given minutes. The server claims it atomically. The resulting authorization code is also single-use, even across simultaneous exchanges.
5. Five wrong codes void only that approval request. The owner can start again from the client and use their still-valid code. The source also gets 10 approval attempts a minute (`consentAttemptsPerMinute`).
6. On success, the page returns 200 and navigates to the callback without relaxing `form-action 'self'`. The no-referrer policy can make the browser send `Origin: null`. Only the consent POST accepts that origin, and it still needs the unguessable handle for the live request and a valid code for its client. Verify the form and callback in Chromium at go-live.

Why this one: it needs no new credential type, the code travels only over the channel already trusted for their identity, it can't be replayed, and a guess is bounded (60 bits of code, five tries per request, rate-limited per source). A passkey would be stronger at the device level but needs WebAuthn registration and a recovery story first.

## Redirect URIs

Preregister the Grok Bot in `preregisteredClients`: choose a fixed public client ID, configure that ID in the connector, and set `redirect_uris` to its verified callback. Preregistered IDs are available even when `maxClients` has stopped dynamic registration. `redirectUriAllowlist` holds exact URIs. Dynamic registration and authorization both refuse anything else. Registration treats an omitted authentication method as `none` and refuses explicit confidential-client methods. Cursor's callback, `https://www.cursor.com/agents/mcp/oauth/callback`, comes from an unofficial forum guide. The server logs what each live client actually sends (`"event":"register"` and `"event":"authorize"` with `redirectUris` and `redirectUri`). Record the first live value and correct the allowlist to match.

## Health probe

Run the alarm probe on the same host as the service. It fetches the discovery documents and opens MCP at the advertised URL. It exchanges the refresh token as `ratking-probe` directly on the loopback listener, not through Serve. The probe-scoped `whoami` checks the mailbox with a lease-free read before returning the name and DID; it never returns mail. The probe terminates its MCP session when done.

1. Mint the probe grant once. The token is written to a new 0600 file, never printed:

   ```sh
   ADMIN probe-grant --config /etc/ratking-mcp/<slug>.json --as <name> --days 365 --out /var/lib/ratking-mcp/<slug>/probe.token
   ```

   Move the file's contents into the secret store for the probe, then delete the file.

2. Each cycle:

   ```sh
   RATKING_MCP_PROBE_REFRESH=<leased> node bin/ratking-mcp-probe.ts --url https://mcp.example.invalid:8443 --token-origin http://127.0.0.1:18790
   ```

   It prints one JSON line: `{"ok":true,"latencyMs":...,"name":"<name>"}` and exits 0, `{"ok":false,"step":"...","reason":"..."}` and exits 1, or a usage line and exits 2. Alarm the owning desk on a non-zero exit or no output.

Probe refresh tokens don't rotate. They expire at the time set by `--days`. Probe access tokens can call only `whoami`, not `pending` or any inbox resource operation. Probe token exchanges have their own rate-limit bucket and are refused unless the TCP peer is loopback with no `X-Forwarded-For`. The local token origin must be a numeric loopback address. Use the listener port from the instance config.

## Sessions

A session closes after 30 minutes with no request and no open event stream (`sessionIdleSeconds`). Each grant keeps at most 8 sessions (`sessionsPerGrant`); opening another closes its least recently used one. Housekeeping runs every minute. It drops expired authorization codes, approval requests and local rate windows. On disk it removes expired consent files and grants past their refresh expiry, clients older than 24 hours with no live grant, and revocation tombstones past the configured retention window. Dynamic registration is capped at 200 clients by default (`maxClients`).

Registration, authorization, revocation, token and consent limits use the forwarded address when Serve connects from loopback. Without a forwarded address they fall back to the client ID when available. Keep the listener on loopback and verify the forwarded source on the real Serve path before mounting.

## Revoke and rotate

Revocation takes effect at the next request. Every request checks that its grant is still live, and live push sessions on a revoked grant close at the next inbox change.

```sh
ADMIN grants --config /etc/ratking-mcp/<slug>.json
ADMIN revoke --config /etc/ratking-mcp/<slug>.json --grant <id>
ADMIN revoke --config /etc/ratking-mcp/<slug>.json --client <client-id>
ADMIN revoke --config /etc/ratking-mcp/<slug>.json --all
```

The admin CLI refuses to run unless its uid owns the state directory, so files it writes stay readable by the service.

Each successful refresh rotation resets the idle deadline (`refreshTokenSeconds`, 30 days by default). An active connector can keep refreshing indefinitely unless you set `refreshAbsoluteSeconds`, which caps lifetime from initial grant issuance. A client that lost the response can retry with the same old token for 60 seconds and gets the same new refresh token back; a retry does not extend the deadline. After that, replay of a retained previous token revokes the grant. A token that was never issued is simply refused and changes nothing. `/revoke` always answers 200, as RFC 7009 requires, but revokes only for a token that matches the grant's live or earlier refresh token, or a valid access token, of the calling client.

## Logs

One JSON line per event on stderr, read through the journal. Client and grant ids appear as 12-character SHA-256 prefixes (`client`, `grant`); `ADMIN grants` prints each grant's `grantRef` and `clientRef` to match them.

- `tool` and `resource`: client, grant, tool or resource, outcome, latency and message ids.
- `auth`, `limit`, `http`: refusals and handler failures.
- `register`, `authorize`, `consent`, `revoke`, `subscribe`, `notify`, `session`: OAuth, push and session events.

Lines never carry message bodies, summaries, tokens, codes or keys.

## Rollback

`serve.sh tailnet /etc/ratking-mcp/<slug>.json --off`, then `systemctl disable --now ratking-mcp-hosted@<slug>.service`. Keep the state directory: it holds the revocation tombstones. Revoking `--all` before rollback makes sure no token outlives it.
