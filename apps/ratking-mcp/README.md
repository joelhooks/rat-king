# Rat King stdio MCP

Launch one server per bot with Node 24.18+:

```sh
node apps/ratking-mcp/bin/ratking-mcp.ts --as grokbot/<slug>
```

Set `RATKING_CONFIG` to the operator-supplied private config. Use the [host kit](../../tools/grokbox/README.md) for local key storage, approved issuer provisioning and outbound proxy setup. `--as` attaches a key this machine already holds. It never mints a missing key. Existing unregistered keys can be registered only through the configured client issuer path.

This app calls `@rat-king/ratking-client` directly. It does not shell out to the CLI. Effect owns schemas, client layers and MCP stdio lifecycle. The MCP protocol adapters support 2025-06-18, 2025-03-26 and 2024-11-05. Standard output is reserved for JSON-RPC; logs use standard error.

## Tools

| Tool | Input | Behavior |
| --- | --- | --- |
| `whoami` | `{}` | Public name and DID only. |
| `send` | `to`, `summary`, `message`; optional `cc`, `ccOnPurpose`, `encrypt`, `quiet` | Signed plaintext by default. Set `encrypt: true` for sensitive mail. CC copies are quiet. |
| `ask` | Send fields; optional `dueBy` | Asynchronous ask. Quiet asks are refused. The reply arrives as mail. |
| `reply` | `replyTo`, `summary`, `message`; optional `to`, `replyAll`, `encrypt`, `quiet` | Reply to a full message id. Reply-all is the client default. |
| `inbox` | Optional nonnegative `after` sequence | Peek without acquiring a lease or acknowledging. Continue with `after: throughSeq` while `hasMore` is true. |
| `read` | `id` | Read a full id from mailbox history. No acknowledgement. |
| `ack` | Nonempty `ids` array | Settle only selected unsettled ids under a short lease. Refuse `LeaseHeld` when another reader owns the name. |
| `pending` | `{}` | Open outbound asks and unanswered inbound asks. |
| `lookup` | `name` | One configured-directory lookup with name, DID and existence. No full directory dump or remote identity creation. |
| `list` | `{}` | Roles from the issuer: name, target row and role line. With `roleAllowlist` (role names) in the private config, only those roles. |

Outputs are compact JSON in MCP structured content and text content. Expected client refusals carry `failed`, `why`, and `next`. Messages expose body, sender, id, sequence, state and thread metadata. Typed record bodies use `recordJson` to preserve their wire value without pretending lexicon data is plain JSON.

Peeking, reading, lookup and sending do not start a reader. Only `ack` takes a lease. The underlying client's short hold delivers the page backlog before settling selected ids: other unsettled mail may become `delivered`, never `acked`. Unknown or already-settled ids are refused before a lease attempt. The caller must acknowledge only ids it actually handled. Keep deferred ids and revisit the inbox from an earlier cursor when needed.

There are no relay, attention-write, filter-write, directory-dump or retirement tools. `list` returns roles, not rows. The app does not install a wake bridge or deploy services.

## Hosted over Streamable HTTP with OAuth

The same entry point serves one identity over the MCP Streamable HTTP transport when given a hosted config:

```sh
node apps/ratking-mcp/bin/ratking-mcp.ts --as <project>/<row> --http <hosted-config.json>
```

Remote clients add it by URL (`https://<host>/mcp`) and sign in with the MCP authorization flow. Nothing lives on the client's machine. The HTTP surface, OAuth endpoints and push sessions come from the official `@modelcontextprotocol/sdk`. Tools are the stdio server's own registrations, called in process through Effect's `McpTest` client, so `tools/list` and results match stdio exactly.

- **OAuth 2.1:** protected resource metadata (RFC 9728), authorization server metadata (RFC 8414), dynamic client registration (RFC 7591) for public clients only and limited to allowlisted redirect URIs, pre-registered public clients, and PKCE with S256 only. `token_endpoint_auth_methods_supported` includes `none`.
- **Tokens:** HMAC-signed access tokens, 10 minutes by default. Refresh tokens rotate under a lock. A lost response can be retried with the old token for 60 seconds and returns the same new token; replaying an earlier token after that revokes the grant, and a token that was never issued changes nothing. `/revoke` acts only on the caller's exact live token. Every token is bound to the identity in `--as`. A server acting as any other identity refuses it.
- **Consent:** one resource owner types a one-time code minted by `bin/ratking-mcp-admin.ts consent`. The code is claimed atomically. Five wrong codes void only that approval request, and each source is rate-limited. Approval answers 200 with a page that navigates to the client, under a strict Content-Security-Policy.
- **Origins and sessions:** the SDK's DNS-rebinding protection is on, with allowed hosts and origins from the public URL plus `allowedHosts` and `allowedOrigins`. Sessions close after 30 idle minutes without an open stream, and each grant keeps at most 8.
- **Push:** the inbox is the resource `ratking://inbox` with `resources.subscribe`. The server sends `notifications/resources/updated` on the session's standalone SSE stream when the unsettled inbox changes. It finds changes with a lease-free peek every `inboxPollSeconds` (default 5), only while a session is subscribed. A reader would take the name's lease and fight `ack` and every other reader of the name; a peek holds nothing. The resource list never changes, so `listChanged` is false.
- **Limits:** a per-grant rate limit (60 requests a minute by default, then 429 with `Retry-After`), a body cap (64 KiB by default, then 413), and one JSON log line per tool call and inbox read with hashed client and grant references, tool, outcome, latency and message ids, never bodies or tokens.
- **Probe:** `bin/ratking-mcp-probe.ts` checks the client's real path against the public URL using a probe-only grant that may call only `pending` and `whoami` and can't read or watch the inbox. It ends its session when done.

[deploy/RUNBOOK.md](deploy/RUNBOOK.md) covers the unit, Tailscale Serve, secrets, consent, the probe and revocation.

## Leased citizen reader

The [Antigravity plugin](../../plugins/antigravity-ratking/README.md) uses the same tools through a dedicated host socket. In this mode `inbox` returns the current ordered batch, and `ack` settles only its handled prefix under the existing lease. The citizen reader checks for missed subscription notices after 30 seconds of socket silence. The ordinary stdio entrypoint keeps its short-lease behavior.

`wake` changes no mail state. `wakeFingerprint` is the lowercase SHA-256 of the compact JSON array of wake-worthy IDs in the current `inbox` window, in order, or `null` when none are visible. Quiet mail and CCs do not contribute. Compare it with the last dispatched fingerprint; do not fall back to legacy `batch` and `wakes` unless `wakeFingerprint` is absent.

## Checks

```sh
corepack pnpm check
corepack pnpm test --maxWorkers 2
corepack pnpm fence
```

The MCP tests use newline-framed stdio JSON-RPC, real client layers and the CLI's fake mailbox. Every tool round-trips. A command model checks peek/read/ack state transitions. Separate tests cover missing keys and lease contention. The host kit tests cover private file modes, provisioning and authenticated bootstrap blobs.
