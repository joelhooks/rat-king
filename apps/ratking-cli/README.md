# ratking

The Rat King command line. It is a client of `@rat-king/ratking-client`, the same core the Pi tool uses.

```
ratking send  --to <name> [--cc <name>]... [--summary <line>] (--body <text|-> | --record <file> --type <nsid>) [--encrypt] [--cc-on-purpose] [--allow-secret]
ratking ask   --to <name> --body <text|-> [--summary <line>] [--wait --timeout <s>] [--due-by <epoch-ms>] [--encrypt] [--allow-secret]
ratking reply <id> --body <text|-> [--cc <name>]... [--summary <line>] [--only-sender] [--to <asker>] [--encrypt] [--allow-secret]
ratking inbox [--all] [--after <seq>] [--hold]
ratking inbox export --message-id <id> [--sender <did>] [--out <file>]
ratking envelope verify <file> --sender <did> [--recipient <did>] [--key <jwk-file>]
ratking read <id>
ratking thread <id>
ratking pending
ratking whoami
ratking doctor
ratking health <name> [--as operator]
ratking standing <name> [--json]
ratking attention show [--of <name>]
ratking attention set [--model none|jev] [--body never|summary|full] [--now <0..1>] [--later <0..1>] [--judgment <text>] [--timeout-ms <n>]
ratking attention dnd <90m|2h|1d> [--note <text>]
ratking attention available
ratking attention allow|refuse|forward <name>... [--remove]
ratking attention mute (--thread <ref> | --group <ref>) [--remove]
ratking attention test [--message <id> | --from <name> --kind message|ask|reply|data [--cc] [--thread <ref>] [--group <ref>]]
ratking attention log [on|off]
ratking filter add '<rule-json>'
ratking filter remove <id>
ratking filter list
ratking identity | provision | retire | unretire | retired | traffic
ratking retired-import --file ./retired-names.txt
ratking snapshot --out <new-directory>
ratking resolve --names <file> --out <new-file>
```

Client commands take `--as <name>` and `--json`. `health` defaults its signer to `operator`, not the inspected name. `standing` takes no `--as`; it signs with the host issuer key. Other client commands normally use `RATKING_NAME` when `--as` is omitted.

In a detected non-desk harness, the default is `<project>/<harness>-<id>`. The ID is a digest of the harness session ID; a resume that changes the ID gets a new name. An unscoped inherited name supplies the project if it is a valid project slug. Otherwise the CLI warns and keeps the inherited name.

T3 keeps first priority. Next come Claude Code, Codex (thread before root), OpenCode and Grok. Pi exports its chosen `RATKING_NAME` and stamps `RATKING_PI_SESSION`. Bash for that session uses its actual name, including named forks and Muster rows. A Pi child with a different `PI_SESSION_ID` derives its own. An unstamped Pi or caller without a session marker keeps the old default. Pi clears inherited foreign session markers at extension load.

`whoami` previews without minting. The first send calls the same locked `ensureIdentity` in `packages/ratking-client/src/identity.ts` as T3's `enrolAndMint` in `packages/ratking-client/src/t3-enrollment.ts`. The lock covers checking for a key, storing a new key and registering it with `issuer.ensure`. Before minting, `inbox`, `pending` and `read` report the missing key without failing. After minting they peek as the harness without taking a lease. `ask` and `reply` name the reply mailbox. Harness names are send-only; `inbox --hold` is not available on that path, and the CLI has no separate ack command.

`--as` cannot select the inherited name or its aliases. This is attribution, not isolation: a caller can unset `RATKING_NAME` or select another held key, including another desk's. Each detected session can mint one identity. Retiring identities unused for 30 days is a follow-up, not an automatic cleanup.

## Local receipts

```sh
ratking sent --as example/writer --since 2026-01-01T00:00:00Z --to example/reader --json
```

Read the [shared client ledger](../../packages/ratking-client/README.md#acceptance-receipts) without contacting the mailbox. Omit `--to` to include every recipient, including quiet copies. Local aliases work. For a role, use the recipient name at the time of the send. The optional `--since` filter includes the specified instant. JSON returns `from`, `receipts` with millisecond timestamps and `skipped`, the number of corrupt or incomplete rows across the files scanned. An acceptance is not a delivery or an ack. An empty result means there is no matching local evidence in retention.

The CLI also keeps a separate plaintext history for `ratking thread`, even for encrypted sends. The receipt ledger never copies those bodies or summaries.

## Client proof

```
node apps/ratking-cli/bin/client-proof.ts [--smoke]
```

The proof tests the tree its own file lives in, with the node that runs Pis, and prints one JSON receipt (`schema: rat-king.client-proof.v1`) on stdout. `--smoke` only imports the pi-ratking extension and this CLI's module graphs and mints nothing. The full proof then reads the mailbox version, mints two throwaway `client-proof/canary-<host>-<sha>-<suffix>-a|b` names through the host issuer, takes B's lease with the reader Pis use, sends B an encrypted nonce from A, waits up to 30 seconds for B to consume it and for the mailbox to record the ack, runs the outage check, releases B's lease, and retires both names. A failure after minting still retires them, and so does a step that throws. The budget is 180 seconds in full mode (90 for the steps, 60 for the outage, 30 for reconnect) and 90 in smoke, with 15 more for that cleanup. The mailbox recheck after a failure runs inside the budget and is skipped when less than 10 seconds remain. Worst-case wall time is 195 seconds in full mode and 105 in smoke, plus a few seconds of module loading and `git`. A caller should allow 240 seconds before sending `SIGTERM`, and send `SIGKILL` 30 seconds after that.

The outage check catches reader-retry leaks before they roll. B reaches the mailbox through a local TCP proxy, and only B: A, the issuer and the host are untouched. The proof forces GC and reads `heapUsed`, then cuts B off for 60 seconds, sampling heap again halfway. The proxy keeps listening throughout and drops every connection while it is down, so B sees each connection reset and no other process can take the port. It fails if B's reader never left `Live`, does not hold its lease again within 30 seconds of the restore, or retains more than 50 MiB more heap than at the start. The host's `directory.json` is copied into the proof's state first, because the leak grows with directory size. The receipt's `outage` field records the samples in MiB, the retry count and the reconnect time. When the mailbox endpoint is not plain `http` it is `{skipped: true, reason}` instead. Smoke mode skips the check.

State lives in a temporary directory removed on exit. New keys stay in memory; the only secret read is the configured host issuer identity, by lease. `RATKING_*` (except `RATKING_CONFIG`) and `MUSTER_*` are ignored by the proof's configuration, so a desk's name, owner or signer never leaks in. The process environment itself is unchanged, so child processes such as `git` and the secret store's lease command inherit it. Nothing is written under `~/.local/state/rat-king/pi`, and the retired names are hidden from `ratking list`. A live Pi that refreshes its directory while a proof runs may still mirror the throwaway names' public documents into its own cache.

`SIGTERM` and `SIGINT` interrupt the proof. The interrupt still retires any names it minted, within the 15-second cleanup grace, and removes the temporary directory. A second signal kills the process at once. An interrupted run prints a failing receipt with class `proof`, the step it was in, and its cleanup outcome, then exits `1`. A run that crashes outside a step prints a `build` receipt if it crashed before minting and a `proof` receipt otherwise.

Besides `verdict`, `steps` and any `failure` and `cleanup`, the receipt carries `host`, `tree` (the `HEAD` sha), `mailbox` (the mailbox's version) and these fields:

- `dirty`: true when tracked files differ from `HEAD`, or when `git` could not say. The receipt then doesn't name the code that ran. **The client roll must treat a dirty receipt as no proof.**
- `leakProof`: true only when the outage check measured heap and passed. A full receipt with `leakProof: false` proves nothing about retry leaks, even when `verdict` is `ok`. **The client roll must hold on it.**
- `names`: the two throwaway names, present only once minting began.

A failure carries `class` (`build`, `proof` or `mailbox-unavailable`), `step` and at most 300 bytes of detail. A mailbox version read that fails is `mailbox-unavailable`. So is a proof failure on a later step when its typed cause says the issuer, auth or mailbox never answered (a transport failure or a 5xx), or when an authenticated recheck fails the same way: a directory read from the service issuer signed with the host identity, or a version read when no service issuer is configured. A health check alone can answer while the issuer behind it is still down. Reason text never decides the class. A recheck the issuer refuses, such as a credential refusal, leaves the failure a `proof` failure. Exit `0` means ok, `75` means mailbox unavailable (retry later), and `1` means any other failure. Pass `--smoke` or nothing; any other argument exits `2`.

## Exit codes

- `0`: success, including `--help` and `--version`.
- `2`: usage errors, including unknown commands or flags, missing required inputs and invalid flag values. Parser failures print a JSON object with `failed`, `why` and `next` on stderr. Run the suggested `--help` command to see accepted inputs. Commands with no required inputs still accept an empty argument list.
- `1`: unhandled runtime failures, such as an unreadable resolve input or failed operator configuration.

Existing client refusal codes remain unchanged: `2` for rejected requests, `3` for partial or uncertain outcomes, and `4` for a held reader lease. Exit `2` is therefore not exclusive to parser errors. The standalone `apps/mailbox/cli/main.ts` uses the same parser exit rule.

## Identity

Config is the Pi tool's: `RATKING_CONFIG`, else `~/.config/rat-king/pi.json`, with the name's key in the host secret store. `--as` is accepted only for names whose key this machine holds. `whoami` prints the name, DID, key source and the current lease holder.

## Proving who sent a message

A plain Node process can prove the sender of a signed plaintext message without Pi or a reader lease.

`ratking inbox export --message-id <id> --as <name> --out card.json` fetches that message's admitted envelope from the caller's own mailbox by exact ID (`mailbox.listPage` with `id`) and writes it, with its receipt, as `sh.mschf.ratking.envelopeExport#v1` JSON at mode 0600. Read state does not matter; acked mail exports too. It always prints `senderDid` and `keyId`, so a consumer can take its DID pin from a real message; without `--out` nothing is written. `--out` never overwrites: an existing path refuses with `OutExists` and is left untouched. If two senders used the same ID, pick one with `--sender <did>`.

`ratking envelope verify card.json --sender <did> [--recipient <did>]` passes only when:

- `aad.senderDid` equals `--sender`, and `aad.recipientDid` equals `--recipient` when given;
- `openPlaintext` accepts it: the signed inner metadata matches the envelope, the application signature's `keyId` is under the sender DID, and the signature verifies;
- `expiresAt`, if present, is in the future.

Verify authenticates the signed message only. The receipt and admission sequence stored beside it in the export are the mailbox's unsigned record and are not checked.

With `--as <name>` it resolves the signing key through the mailbox's `getPeerDocument`; the key must be an `authentication` method controlled by the sender DID. With `--key <file>` it runs offline from a public P-256 JWK whose `kid` must equal the envelope's `keyId`. The online path checks the sender's current document, so a message signed before a key rotation verifies only with `--key`.

On success it prints `senderDid`, `keyId`, `recipientDid`, `messageId`, `expiresAt` and the signed body. On failure it exits `2`, and the refusal tag names the check: `SenderMismatch`, `RecipientMismatch`, `Expired`, `Encrypted` (encrypted envelopes are refused; plaintext only for now), `Unreadable`, or `EnvelopeFailure` with the exact envelope reason, such as `Unauthorized signing key` or `Invalid application signature`.

## Lease rules

- `send`, `ask` and `reply` sign with the name's key and never take the lease, so a live Pi holding that name is undisturbed.
- `inbox`, `read`, `thread` and `pending` peek. They list and open, and never deliver, ack or take the lease.
- `inbox` asks what is still waiting, even behind the reader's saved position. `--after` checks the events on that page against what is waiting now. Follow `throughSeq` while `hasMore` is true, even on an empty page. `--all` shows history instead.
- `inbox --hold` takes the lease and shows up to 20 waiting letters, oldest first. If a live reader holds the lease it refuses `LeaseHeld`, names the session and takes nothing. It waits for each output write before acknowledging that letter. A late letter carries its age. Letters assigned to a delegate or impossible to open do not use up the 20 places. `skipped` counts them by reason. Repeat the command when `remaining` is positive. With `--after`, that count covers only the selected page.
- With `--hold --json`, read one complete line. `held` lists letters written, `acknowledged` counts confirmed acknowledgements and `ok` comes last. A broken pipe can leave incomplete output. Check the inbox again rather than assuming an interrupted run succeeded.

## Health

`ratking health <name>` reads one name's operator-only `mailbox.nameHealth` projection. It shows the lease holder, generation and expiry, the local reader heartbeat when it matches that lease, the last ack, the oldest delivered wake's id, sender and age, and the count of delivered-but-unacked quiet copies. It reads local Herdr pane status only when a matching local heartbeat establishes locality. It shows a visible current-session turn record when one exists; encrypted or absent records remain unknown. The verdict is `ok`, `reader stuck`, `agent not taking turns`, or `unknown (why)`.

A delivered wake becomes overdue strictly after 180 seconds while its lease is live. Reader progress uses the existing five-minute threshold. Quiet copies do not trigger the wake verdict. Unknown or incomplete observations never claim health. Human output uses the owned TUI primitives in twelve bounded lines; JSON retains full identifiers and facts. The command does not attach, mint identities, take or renew leases, deliver, ack, change preferences, send mail, or restart processes. No restart option is provided.

Senders declare per-recipient `woke` and `wakeReason` at admission, outside the encrypted envelope. `ask` wakes its recipients; ordinary CC, explicit quiet mail and data records do not. The health projection reads those declarations without decrypting content. Legacy signed plaintext payloads can supply missing intent. Legacy encrypted delivered mail without intent remains incomplete, and the quiet-copy count is then a lower bound. The projection returns metadata only, never envelopes, ciphertext, summaries or bodies. A missing operator key or refused projection produces an unknown screen.

Health reads have a ten-second deadline. The server examines at most 10,000 delivered receipts per name and marks larger snapshots incomplete. It reads at most 128 legacy envelopes for plaintext intent fallback; messages with declared intent need no envelope read. Visible turn lookup scans at most 100 traffic pages, with a ten-second deadline. Normal turn records are encrypted to their owners and therefore remain unknown to the operator; a sender-declared turn-status metadata field is a follow-on, not permission to lease owner keys.

## Standing

`ratking standing <name>` answers whether a name is held, for any agent on an enrolled host. It signs one `identity.getStanding` request with the host issuer key, as directory reads do. It needs no Rat King name, operator rights or lease, mints nothing, and works in T3 threads and harnesses.

```json
{
  "command": "standing",
  "ok": true,
  "did": "did:web:team.desk.agents.example.invalid",
  "name": "team/desk",
  "observedAt": "2026-01-01T00:00:00.000Z",
  "resolved": "template",
  "status": "live"
}
```

`did` is the DID it asked about. `resolved` says where that DID came from: `reserved` (this host's `reserved` map), `configured` (built from the template, and listed in one of this host's `documents` files) or `template` (built from the template, and not found in those files). An unreadable `documents` file also reads as `template`.

| `status` | Meaning | What an alarm should do |
| --- | --- | --- |
| `live` | The last lease the Mailbox published has not expired. | Nothing. |
| `idle` | That lease expired or was released. | Treat it as probably no reader. A running reader whose pushes to the Issuer keep failing past the last published expiry also reads `idle`. |
| `retired` | The Mailbox enforces a retirement. | Point the alarm at the successor. |
| `unknown` | The DID has an identity, but the Issuer holds no usable standing for it. | It is not evidence of a reader, or of a stopped one. See below. |
| `notFound` | The Issuer has no trace of the DID: not registered, not configured, never held, no cached document, no recorded retirement. | Fix the alarm. The name is misspelled, or this host lacks its `reserved` entry. |

`observedAt` is `null` for `unknown` and `notFound`.

`unknown` has four causes: no reader has held the name since the projection shipped and it was never seeded, two pushes conflicted at the same revision, the projected view is off, or the name is retired only in the legacy index. A running reader publishes at least every 150 seconds, so `unknown` on a desk for more than five minutes means the Issuer is not hearing from a reader; alarm on that. Send-only names never hold a lease, so they stay `unknown`.

`observedAt` is when the Mailbox captured that standing, not when you asked. A healthy reader renews about every 150 seconds, so an `observedAt` up to that old is normal on a `live` name. After a crash the name reads `live` until its lease expires, at most five minutes. See [NAME-STATE.md](../mailbox/NAME-STATE.md#how-fresh-is-live).

A failed read says `StandingUnavailable` and carries no `status`. It says nothing about the name; do not treat it as `unknown`.

| Exit | Meaning | Causes |
| --- | --- | --- |
| `0` | The Issuer answered. Read `status`; `notFound` exits `0` too. |  |
| `2` (`1` in a T3 thread) | Temporary: try again later. | No answer in ten seconds, server unreachable, HTTP 5xx, 408 or 429, or the host key could not be read. |
| `3` | Permanent: fix it first, a retry alone gets the same answer. | Invalid name, no service issuer in this host's config, a host that is not enrolled, a server without the method (HTTP 404), any other refusal, or an answer this CLI cannot read. |

A wrong flag, a missing name, or a CLI too old to have `standing` also exits `2`, but prints help text instead of JSON. Treat output that is not JSON as a broken caller, not an outage.

Local reserved names and aliases resolve. Roles do not: ask about the row a role points to.

Each call costs one signed GET, the usual signer checks with one replay-cache write, and up to six indexed Issuer lookups: up to four to see whether the DID is known, one for its standing row and one for a legacy retirement. It opens no Mailbox, so polling it does not wake the name. The deadline is ten seconds.

## Attention

`ratking filter add '{"id":"quiet-fleet","match":{"from":"fleet/*"},"route":"quiet"}'` adds or replaces a first-match receiver rule; `remove <id>` deletes it and `list` shows local hits and expiry (`--json` includes full rules). Routes are `wake`, `quiet`, `digest` with `minutes` (1–1440), and `hide`, with optional ISO `until`; filters never change durable delivery, operator mail or direct asks.

Writes read the stored preferences, change one thing and put the whole record back, so model, mutes, lists and probabilities you did not name stay as they were. Probabilities are decimals 0..1 at the shell. `attention test` is read-only: it loads your levers, runs the same `attend` the reader runs and prints the verdict, and calls neither `putPreferences` nor `putStatus`. If levers are switched off (`RATKING_ATTENTION`), it says so and the verdict is the plain intent default. `attention log` only shows and toggles the `log` preference; no outcome store exists yet, so it lists no outcomes.

## Operator commands

`identity`, `retired` and `traffic` mount the `apps/mailbox/cli` commands unchanged. `provision`, `retire` and `unretire` use the same remote operations, then update the host-local retired listing overlay after success. They need the operator `RAT_KING_*` configuration described in `apps/mailbox/cli/README.md`; the overlay also uses the local Pi configuration. If the remote operation succeeds but the local update fails, the error states that partial outcome. The standalone mailbox CLI never changes this overlay.

### Local retired listing overlay

`ratking retire --as <name> [--successor <name>]` signs with the name's local key and prints a JSON receipt. Its `unread` field counts the letters nobody acknowledged, also those a reader took but never showed, and names their senders by DID; without the field they couldn't be counted. The same in plain words goes to stderr. Stop the reader first. The CLI refuses if its lease check finds a live reader, but the check and retirement are separate requests: do not start another reader during retirement. If the local key is missing, use `ratking retire --name <name> [--successor <name>]` with operator authority.

`ratking retired-import --file ./retired-names.txt` reads one name per line, ignores blank lines, and validates the entire file before writing. It prints `{ "added": 12, "already": 3 }`. Repeating an import preserves existing retirement metadata. It makes no network requests and needs no operator identity.

The overlay lives at `<state>/retired.json`, beside the configured local state. It uses the directory lock and a mode-0600 temporary file plus rename. Importing or changing the overlay never changes `directory.json`, peer documents, sender-name mappings, recipient resolution or name-claim guards.

Command-issuer clients hide overlay names from their default lists. `all: true` includes them marked `retired`; `status: retired` lists them locally. Live and idle filters still require a service issuer. Service-issuer listing ignores the overlay and continues using the issuer's directory.

Own retirement records a local tombstone. Successful registration, provisioning, lease acquisition or `ratking unretire` clears the name's tombstone. A normal peer-document lookup does not clear it. The overlay is per host: remote operator changes are not pushed into other hosts' files. Import only a separately verified retired-name list; absence from this overlay is not proof of a live lease. An unreadable overlay warns and leaves listing visible rather than blocking communication.

### Complete issuer snapshots

`ratking snapshot --out <new-directory>` exports the issuer's complete live and retired name lists for callers sync. It uses the existing signed transport and leases the credential named by `RAT_KING_OPERATOR_IDENTITY` from agent-secrets. Configure `RAT_KING_ENDPOINT`, `RAT_KING_SERVICE_DID` and `RAT_KING_ISSUER_LABEL` alongside that secret name. The label is the issuer's placement label, not its URL or DID. The command never prints the credential.

Run from the repository root with that operator environment loaded:

```sh
node apps/ratking-cli/bin/ratking.ts snapshot --out "$HOME/ratking-snapshot-$(date -u +%Y%m%dT%H%M%SZ)"
```

The output parent must exist and be writable. The output directory must not exist. Every page of both contracts must succeed before any snapshot file is written. There is no page cap. A repeated cursor produces `RepeatedCursor` rather than an incomplete snapshot.

The command stages `names.json`, `retired.json` and `issuers.json` beside the destination, then publishes the directory with one rename. Files use mode `0600`; the directory uses `0700`. The two list files share a fresh `snapshot` run id, `complete: true` and exact `total` values. Neither contains a remaining cursor. `issuers.json` maps live names to the configured placement label. Collection rejects conflicting documents for the same name; identical duplicates retain the first configured placement.

Success prints one JSON receipt containing `snapshot`, `totals`, per-issuer `pages` and file `sha256` hashes. Failure prints a JSON diagnostic on stderr with `error`, `failed`, `why` and `next`, exits nonzero and does not publish a bundle. Existing output stays unchanged. Use a new output directory when retrying an `OutputExists` error. These exports are complete traversals, not an issuer-wide transactional read: names can change while pages are fetched.

### Per-name resolution

`ratking resolve --names <file> --out <new-file>` reads a JSON array of unique, nonempty names. It tries the local directory first, then canonicalizes aliases and refreshes the derived DID through the operator's signed mailbox client. It never sends mail, mints identities or updates the local directory.

Load the same four `RAT_KING_*` operator settings used by `snapshot`. The local directory, reserved names, configured documents and DID template come from `RATKING_CONFIG` (otherwise `~/.config/rat-king/pi.json`). The operator endpoint and service DID, not the Pi endpoint, own the refresh requests.

Run from the repository root with that environment loaded:

```sh
node apps/ratking-cli/bin/ratking.ts resolve --names "$SYNC_INPUTS/selected-names.json" --out "$SYNC_INPUTS/resolve-run.json"
```

The output is `{resolved: {name: {did, document}}, unresolved: [{name, reason}], total, run}`. Keys retain the requested names, including aliases. Each lookup has a ten-second deadline, with at most four in flight. A failed or timed-out lookup does not abort the rest. Reasons are only `unknown-name`, `refresh-failed`, `invalid-document` or `did-mismatch`, never exception text. A timeout uses `refresh-failed`. Documents pass the mailbox client's public-document schema; private JWK fields refuse and unknown fields are not exported.

The output parent must exist and support hard links. The command stages a `0600` file beside the destination and atomically links it into place without overwriting another writer. Success, including partial resolution, prints one JSON receipt with `resolved` and `unresolved` counts, `total`, a fresh `run` and the file's `sha256`. Bad input, configuration or publication fails nonzero, prints `failed`, `why` and `next` on stderr, and does not publish a file. Existing output stays unchanged.

Secret Cell's `callers_sync.py --directory` expects the **inner `resolved` map**, not this command's run envelope. Extract it into a new private file before supplying it to callers sync, and retain the envelope and unresolved list for review:

```sh
(umask 077; set -C; jq -e '.resolved' "$SYNC_INPUTS/resolve-run.json" > "$SYNC_INPUTS/resolved.json")
```

Use fresh filenames for each run. This command resolves an explicitly selected list; it does not select callers or attest issuer-snapshot completeness.

## Output

Human output follows the TUI kit grammar, `🐀 <verb> <party> · <short facts>`, callsign only. `--json` prints one JSON document, `{"command", "ok", ...}`. Errors print the literal prompt (`Tag: why`, `Accepted`, `Fix`, `Debug`), or `{"ok": false, "error": {tag, why, accepted, fix, debug}}` with `--json`.

Exit codes: 0 done, 2 refused, 3 uncertain or partial (a resend can duplicate), 4 `LeaseHeld`.

A send, ask or reply the mailbox could not confirm parks in the name's outbox only when a live reader for that name runs on this host (a fresh `Live` or `Retrying` heartbeat from a running process), because that reader replays and expires it. Then it prints `queued: will deliver when the mailbox is back` with the message id and exits 0; do not resend it. Without such a reader, and always for a T3 relay send, it stays exit 3 as before, and a T3 relay send keeps its review-only dead letter. `pending` replays the outbox with the same id. A new CLI send also retries existing local receipt writes for up to one second without needing a reader or resubmitting those messages. `pending` and `doctor` distinguish accepted mail awaiting receipt repair from the delivery queue. Expiry after two hours means delivery is unconfirmed. Check the mailbox before resending.

## Run

`node apps/ratking-cli/bin/ratking.ts <command>`, or the `ratking` bin of this package.
