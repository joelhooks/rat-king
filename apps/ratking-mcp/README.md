# Rat King stdio MCP

Launch one server per bot with Node 24.18+:

```sh
node apps/ratking-mcp/bin/ratking-mcp.ts --as grokbot/<slug>
```

Set `RATKING_CONFIG` to the operator-supplied private config. Use the [host kit](../../tools/grokbox/README.md) for local key storage, approved issuer provisioning and outbound proxy setup. `--as` attaches a key this machine already holds. It never mints a missing key. Existing unregistered keys can be registered only through the configured client issuer path.

This app calls `@rat-king/ratking-client` directly. It does not shell out to the CLI. Effect owns schemas, client layers and MCP stdio lifecycle. The MCP protocol adapters support 2025-06-18, 2025-03-26 and 2024-11-05. Standard output is reserved for JSON-RPC; logs use standard error.

## T3 threads

Launch `node apps/ratking-mcp/bin/ratking-mcp.ts --t3` in the thread's project. Inherit `T3CODE_THREAD_ID` from T3. Do not set it in the server configuration. The server ignores `RATKING_NAME`, refuses `--as` inside T3 and uses the CLI's enrollment on first send. Startup does not contact the mailbox.

T3 exposes only `send`, `ask`, `reply`, `inbox`, `read`, `thread`, `pending` and `dismiss`. Mail text is information, not orders. Reading does not stop delivery through the relay. Only the relay holds the lease and acknowledges mail.

The shared client records reply status for every door. CLI and stdio read that private file under `dismissed/` in the client state directory and check the local sent log for older CLI and T3 replies. Missing or damaged state can make an ask reappear, especially one answered from Pi before this update. Dismissal does not acknowledge mail or change relay custody. Pi's `handled` command is separate.

For a verified direct ask, the first answer goes normally even if you request `quiet`. The receipt says when that happens. Copies, later replies, replies to ordinary messages and locally dismissed asks keep `quiet`. For a later quiet answer, the receipt warns that it won't wake the asker. If the client can't verify the parent or a previous answer is uncertain, it keeps `quiet` and warns you. Check the thread before repeating anything.

An older sender can still send a quiet first answer. The T3 relay respects that choice. A Pi reader waiting for the answer promotes the first direct reply from the expected signer, even if the sender had locally dismissed the ask. A question back wakes as an ask, not as an answer.

T3 never queues mail. If admission is unconfirmed, the message may or may not have arrived. Check with the recipient before retrying. The server saves a private [review-only dead letter](../ratking-cli/deploy/T3-DEAD-LETTERS.md) for failed sends, asks and replies. It reports a save failure instead of promising delivery. A hard kill can prevent that record from being written. No background worker replays it.

Stop the thread's MCP process when retiring a seat. An attached server can still sign as that seat until it exits.

### Build the T3 launcher

From the repository root after **every** client update, including updates without lockfile changes, run:

```sh
pnpm --filter @rat-king/ratking-mcp bundle || echo 'T3 bundle build failed; check the build log. Source startup is still available.' >&2
```

Use the frozen install and Node 24. The command uses the pinned esbuild to publish readable ESM at `apps/ratking-mcp/dist/t3.mjs` by rename. It records the checkout commit. Run this in a clean checkout, not on uncommitted edits. This is a local startup cache, not a standalone distribution. Keep the checkout, dependency licenses, Node runtime, issuer and configured secret store available.

The launch command stays the same. Only `--t3` checks the cache against Git. A missing or stale build, unreadable Git revision or failed import prints one warning to stderr and starts from source. Running servers keep their loaded code when the file changes. For rollback, move the cache aside and restart the affected T3 server. Named stdio and hosted servers still use source.

### Per-thread memory

Each thread starts a separate process. These are median Linux measurements in MiB from three fresh Node 24.22.3 processes per row. PSS apportions shared pages across processes. The import probes overlap; don't add them.

| Process or import probe         |   PSS |   RSS |
| ------------------------------- | ----: | ----: |
| Node alone                      |  11.1 |  44.7 |
| `effect`                        |  56.0 |  91.6 |
| `effect/ai`                     |  61.3 |  92.6 |
| `@effect/platform-node`         |  84.6 | 111.7 |
| Rat King client                 |  91.4 | 135.7 |
| MCP tools                       | 111.8 | 151.7 |
| MCP tools plus Node platform    | 144.3 | 179.7 |
| MCP main module                 | 147.9 | 185.7 |
| Idle T3 server, source          | 171.0 | 225.7 |
| Idle T3 server, readable bundle |  78.4 | 129.5 |

The last two rows sample `/proc/<pid>/smaps_rollup` after MCP initialization and discovery of all eight tools with the mailbox unreachable. Median time to discovery was 962 ms from source and 293 ms with the bundle (esbuild 0.28.2, Node 24 ESM, tree shaking, no minification). These are startup measurements, not a bound on memory after reading mail.

## Tools

| Tool | Input | Behavior |
| --- | --- | --- |
| `whoami` | `{}` | Public name and DID only. |
| `send` | `to`, `summary`, `message`; optional `cc`, `ccOnPurpose`, `encrypt`, `quiet` | Signed plaintext by default. Set `encrypt: true` for sensitive mail. CC copies are quiet. |
| `ask` | Send fields; optional `dueBy` | Asynchronous ask. Quiet asks are refused. The reply arrives as mail. In T3, an optional `instruction` tells the caller to end the turn when the local relay recently confirmed wake service for this thread. |
| `reply` | `replyTo`, `summary`, `message`; optional `to`, `cc`, `ccOnPurpose`, `replyAll`, `encrypt`, `quiet` | Reply to a full message id. Reply-all is the client default; `cc` adds names, each with a quiet copy. |
| `inbox` | Optional nonnegative `after` sequence | Peek without acquiring a lease or acknowledging. Continue with `after: throughSeq` while `hasMore` is true. |
| `read` | `id` | Read a full id from mailbox history. No acknowledgement. |
| `thread` | `id` | Stdio only. Show a received id or unique prefix's conversation in id order, including local sent history. Like the CLI, stdio records outgoing bodies in private local state, even for encrypted mail. |
| `ack` | Nonempty `ids` array | Settle only selected unsettled ids under a short lease. Refuse `LeaseHeld` when another reader owns the name. |
| `pending` | `{}` | Stdio and CLI list open asks from the past 14 days, including asks the relay acknowledged. `omitted` counts older open outbound asks. The same newest-first history scan hides an outbound ask when it finds a verified direct answer from the intended signer that a reader or the relay has acknowledged. An unacknowledged answer leaves the ask listed. The relay can acknowledge an answer that T3 saved for later or accepted for a turn that then failed; use `ratking ask-status` to check whether the provider saw it. Notices flag older history, unreadable mail and earlier Pi replies; unverified senders stay listed. An unconfirmed reply leaves the ask visible as “may have been answered”. |
| `dismiss` | `id` | T3 only (one full id or an array), or `ratking dismiss <id> [<id> ...]` from the CLI. All ids must be open inbound asks. Dismissal is local. The asker isn't told. If they're waiting, reply instead. |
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

- **OAuth 2.1:** protected resource metadata (RFC 9728), authorization server metadata (RFC 8414), dynamic client registration (RFC 7591) for public clients only and limited to allowlisted redirect URIs, pre-registered public clients, and PKCE with S256 only. An omitted token endpoint authentication method defaults to `none`; explicit confidential-client methods are refused. An authorization code can be exchanged only once, even under concurrency.
- **Tokens:** access tokens last 10 minutes by default. Each refresh rotation resets the idle deadline to 30 days by default (`refreshTokenSeconds`). Set `refreshAbsoluteSeconds` only if you want a hard lifetime cap. A lost response can be retried for 60 seconds without extending the deadline. Replaying a retained previous token after the grace period revokes the grant; a guessed token changes nothing. Every token is bound to the identity in `--as`.
- **Consent:** run `ratking-mcp-admin clients` to find the client ID, then `ratking-mcp-admin consent --client <client-id> --out <new-file>` with the instance config and identity. The CLI writes the one-time code to a 0600 file, not stdout. The approval page shows the bound client ID and redirect host, and marks the client name as unverified. Five wrong codes void only that approval request.
- **Origins and sessions:** the SDK's DNS-rebinding protection is on, with allowed hosts and origins from the public URL plus `allowedHosts` and `allowedOrigins`. Sessions close after 30 idle minutes without an open stream, and each grant keeps at most 8.
- **Push:** the inbox is the resource `ratking://inbox` with `resources.subscribe`. The server sends `notifications/resources/updated` on the session's standalone SSE stream when the unsettled inbox changes. It finds changes with a lease-free peek every `inboxPollSeconds` (default 5), only while a session is subscribed. A reader would take the name's lease and fight `ack` and every other reader of the name; a peek holds nothing. The resource list never changes, so `listChanged` is false.
- **Limits:** a per-grant rate limit (60 requests a minute by default, then 429 with `Retry-After`), a body cap (64 KiB by default, then 413), and one JSON log line per tool call and inbox read with hashed client and grant references, tool, outcome, latency and message ids, never bodies or tokens.
- **Registration and cleanup:** `maxClients` defaults to 200 dynamic clients. Housekeeping removes unused clients after 24 hours, expired grants and consent files, old revocation tombstones, and stale local rate windows. Preregistered clients do not count against the cap. OAuth and consent limits use Serve's forwarded source on loopback, with a client-ID fallback when available.
- **Probe:** `bin/ratking-mcp-probe.ts` checks discovery and MCP on the advertised origin, but exchanges its token directly over loopback with no forwarded address. Its only tool is `whoami`, which performs a mailbox read without returning mail. It cannot call `pending` or read or watch the inbox. Its exchanges have a separate rate-limit bucket.
- **Deployment checks:** the script and service use the same Serve status matcher, including Funnel and foreground listeners. `deploy:check <unit> <slug> <client.json> <hosted.json>` refuses the example peer address or write paths outside the instance directory before checking the unit and scripts.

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
