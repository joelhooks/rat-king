# @rat-king/pi-ratking

A Pi extension that gives any Pi a Rat King name and messaging. It has no Muster dependency. Load it with `pi -e packages/pi-ratking/src/extension.ts`, or install the package; its `pi` manifest names the extension.

## Configuration

The extension reads `RATKING_CONFIG`, or `~/.config/rat-king/pi.json`. Without a valid file, every action fails with `NOT DELIVERED: NotConfigured` and the reader stays off. Example with invented values:

```json
{
  "endpoint": "https://mailbox.example.invalid",
  "serviceDid": "did:web:mailbox.example.invalid",
  "didTemplate": "did:web:{agent}.pi.example.invalid",
  "documents": ["/path/to/public-documents.json"],
  "issuer": { "command": ["sh", "/path/to/mailbox-cli-wrapper.sh"] },
  "reserved": {
    "switchboard": { "did": "did:web:switchboard.example.invalid" },
    "fleet-owner": {
      "did": "did:web:fleet-owner.example.invalid",
      "aliases": ["servo"]
    }
  },
  "refuse": ["fleet-owner"],
  "toolName": "ratking"
}
```

`state` defaults to `~/.local/state/rat-king/pi`. It holds the name claims, read cursors, locks and `directory.json`, the name → DID and public document directory. `documents` lists files of public DID documents, such as the operator-configured fleet documents. `askTimeoutMs` is retained for configuration compatibility. Asks return immediately by default and have no deadline. Quiet direct mail does not start a turn, even from the owner or when matched by a wake rule. It joins an independent run or is appended without a wake at a safe turn boundary or after at most two minutes of idle hold. `ccDigestMinutes` instead holds copies for the configured window (full name first, then project). Expiry can shorten either hold, but does not start a turn. Direct asks and replies to the Pi’s own asks can still wake it. Front-relay work wakes staff even when the original was quiet. Relayed cc copies never wake. A name in `refuse` starts no reader and mints nothing: `status` reports it as refused and every send fails with `NOT DELIVERED: Refused`. Use it for names another reader still holds.

Set `alarmCrashDid` in the receiving Pi's `pi.json` to trust a dedicated alarm's verified DID for crash turn records only. This does not grant operator attention, cross-project wakes, or permission to report other turn states.

Automatic owner turn records default off: set `"turnRecords": true` in `pi.json` or override with `RATKING_TURN_RECORDS=1|0`; operator crash records require `alarm.turnRecords: true` (default off). Upgrade receiving owners first, then enable writers; silent turn/friction receipt is unconditional and agent-initiated friction is not gated. Turn records go to `RATKING_TURN_OWNER` when set, else `MUSTER_OWNER_NAME`; the same name receives operator crash records, so a proof can point them at an observer without rerouting Muster's owner mail. Open async asks do not block turns; confirm dialogs and explicit `ask` with `wait: true` do.

A turn that ends in an error, or at the output limit, is reported as `blocked` with the cause, so it wakes its owner. The reason always starts with `error: ` or `length: `; Muster reads those two prefixes, so don't change them. The cause is one line of at most 280 bytes, and it is withheld if it looks like it holds a credential.

Pi's own retries, and an overflow it compacts and retries, belong to the same turn: the record goes out once, when Pi settles. Mail queued behind a failure is not a retry. The failure is reported first and the mail counts as a new turn. When an answer hits the output limit and Pi goes straight on to queued mail, that report goes out when the whole run ends.

A turn a person stopped is still `done` with `aborted`. If the stop interrupts a retry, that record waits two seconds: a Pi that quits in that time reports the failure instead. A Pi killed outright reports nothing itself.

Esc while Pi waits to retry cancels only the retry, not the run, so the failure stands. With no mail queued it is reported as `blocked` and wakes the owner. With mail queued, Pi carries on into that mail and the session looks the same as a real retry, so the failure is not reported: the owner hears only how that run ends.

## Attention

The reader fetches its own private preferences and public status at startup. Private `putPreferences` and `putStatus` receipts refresh that snapshot. `attentionLevers` defaults to false; `RATKING_ATTENTION=1|0` overrides the host setting. With the flag off, delivery stays unchanged. Deploy the widened mailbox first, restart readers with the flag off, then enable levers separately.

`ratking({ action: "filter", op: "add", rule: { id: "quiet-fleet", match: { from: "fleet/*" }, route: "quiet" } })` adds or replaces a receiver rule; `op: "remove", id` removes it and `op: "list"` lists local hits and expiry (8 per page, use `offset`). Up to 32 rules match exact record `type` (or `message`), exact sender or trailing-`*` prefix, and sender `project`. First live match wins: `wake`, `quiet`, `digest` (requires `minutes` 1–1440), or `hide`; optional `until` is ISO. Rules change wake/display only, never delivery. Operator mail, direct asks and the resolved owner bypass filters. Records keep firing `ratking/record`; quiet/digest record notices wait for the next turn without waking. Only hidden arrivals ack without display. Local hit counts stay in private `state/filters/hits.json` (0600, directory 0700), not in preferences.

`ratking({ action: "attention" })` shows both values. `status`, `until` and `note` replace public status; `prefs` replaces private preferences. The mailbox verifies each write against the name's authentication key. Other authenticated names can read public status, but only the owning DID can read preferences. Jev `now` and `later` use decimals from 0 to 1 in the tool, with at most four decimal places. The wire stores integer `nowBp` and `laterBp` from 0 to 10000. Model scores never feed those rules.

Private preferences optionally accept `digest: [{ name: "project/worker", minutes: 2 }]` (1–1440 integer minutes, at most 256 senders). A listed sender gets `Later` when levers are on. Joel and verified direct owner mail stay `Now`; refusal and allow precede digest. Records without `digest` still decode. Preferences are strict: widen and restart every reader before writing this field. Only the proof reader may write it before the fleet restart.

Typed `sh.mschf.agentgraph.wake` v0.1 records use the same `attend` function. Matched and timed-out watches default to `Next` until idle; failed or missing targets default to `Now`. Levers can move those defaults. Digest windows flush on the minute tick after their deadline. Custom ticks above 90 seconds are logged and clamped to 90 seconds so quiet mail still has a chance to coalesce within its two-minute hold. Wake batches use the wake digest rows, with verbatim `text` in expanded detail, and offer a version-1 `pi-until:follow-up` request with source `ratking`. Direct follow-up delivery is the fallback only when no listener accepts synchronously. Typed wake batches use custom type `ratking_wake`, header `🐀 wake · N`, label/status rows and reason facts `["wake"]`; ordinary quiet-mail digests retain their existing type. Wake custody remains held until display. A cancelled watch silently withdraws held wakes with the same `watch`, settling their receipts and the cancellation; a cancellation after dispatch only settles itself. The strict schema rejects results over 12 lines or 2 KB, and the reader rejects encoded records over 16 KB. No socket path crosses the wire. A validated wake record may be sent to the sender's own primary name and goes through signed mailbox admission and the normal reader; every other self-send, including a same-DID alternate name or a JSON string that resembles a wake, still refuses `Self`. The `record` tool accepts the wake contract and transmits that decoded record directly, including hand-sent cancellations.

Later batches are labelled from their verdict reasons: intent cc digests show `cc digest`, per-sender lever digests show `digest`, and mixed batches show `digest`. Both model content and the TUI use that distinction.

With levers enabled, authenticated Joel/operator mail stays immediate. Direct prompts from the verified resolved turn owner (`RATKING_TURN_OWNER`, else `MUSTER_OWNER_NAME`) keep their intent verdict, even under refuse, DND, mute or a model suggestion. A forged owner label or an unverified sender is not exempt; owner context copies are not direct prompts. Refuse settles an injectable message without waking; DND or a matching thread/group mute holds it unless its authenticated sender is allowlisted. An expired DND `until` stops holding new arrivals. Forward sends encrypted copies signed by the receiving name, preserves the original's delivery and display acknowledgment, and does not forward copies again.

Levers apply only at the injectable-message seam. Typed control records, including turn, friction and crash telemetry, retain their existing silent routing and custody. Refuse, mute and DND do not change how a turn record is handled. Settled messages also keep their existing delivery path. Changing control-record policy needs a separate slice.

### Jev shadow scoring

Shadow scoring is off by default. Opt in one Pi reader with `RATKING_JEV_SHADOW=1` at launch or set its private attention model to `kind: "jev"`. The Pi Model Registry uses `typesafe/jev-latest` with the TypeSafe provider's standard API key environment variable. It does not use stored Pi credentials. The default question asks whether the message needs attention or an answer now. Defaults are 7500 bp for `now`, 2500 bp for `later`, and a two-second timeout. At or above `nowBp` maps to `now`; at or above `laterBp` maps to `later`; lower scores map to `quiet`. None of these predictions can wake, suppress, hold, digest or display mail.

Jev receives the existing summary, message kind, sender, recipient role and quiet flag. It receives the body only when the reader's Jev preferences explicitly set `body: "full"`. Encrypted mail (including encrypted relay originals), unverified senders, `front-desk`, `switchboard/ea` and `secret-cell` namespaces are excluded. The EA reader's incoming mail is excluded as well. Missing credentials, timeouts and provider errors are recorded as skips without logging the error text or changing delivery.

Read the private `state/jev-shadow/<name-label>.jsonl` (0600) with:

```sh
node packages/pi-ratking/src/jev-shadow-cli.ts /path/to/state/jev-shadow/example.desk.jsonl
```

Score rows contain only IDs, timestamps, verdicts, model, probability, latency, token counts and skip codes. The reader deduplicates within a running session; a crash before a mailbox checkpoint can replay a score. Outcome rows join by ID and can arrive before the detached score. A tool call or Rat King send request in the triggered Pi run counts as `acted`; assistant text alone counts as `ack`. No observed woken turn counts as `none`. The report maps `Now` to `now`, `Next` and `Later` to `later`, and `Never` to `quiet`. Records with no rule verdict are excluded from agreement, not from score totals. The last seven days are held out by receipt time. AUC uses observed `acted` labels; mail that rules did not wake does not get a counterfactual label. Keep these journals and the message IDs in the report private. To stop scoring, remove the environment opt-in and set the model kind back to `none`.

## Names

`RATKING_NAME`, set by the launcher, wins. Muster sets `<project>/<row>`. Aliases in `reserved` map to their reserved name. Turn ownership resolves `RATKING_TURN_OWNER` before `MUSTER_OWNER_NAME`, but drops a selected owner equal to `RATKING_NAME` (or `RATKING_PRINT_NAME` when no interactive name is set) without falling back to another owner. The turn reporter also refuses an owner equal to its actual resolved identity. Without an explicit name, an interactive TUI session started outside Muster and not forked uses `pi-<first 8 of session id>` and records it for resume. Print, JSON and RPC sessions remain nameless unless explicitly configured; RPC's dialog support does not make it a TUI session. Forks keep their existing derived-name rules. `/ratking connect [name]` or `ratking({ action: "connect", name? })` connects an interactive session without restarting it; an already live reader reports its current name. An explicit connect name must pass the same derived-name checks. A derived name is never reserved, never another live session's claim and never an existing directory name. Claims are written under a lock.

T3 is the exception for RPC sessions. When `T3CODE_THREAD_ID` is present, Pi reads `~/.local/state/rats-nest/t3-seats/<thread-id>.json` at session start. The host seat launcher writes the record (`name`, `project`, `row`, `lane`, `enrolledAt`) in a private directory, with both directory and file closed to group and other access. The scoped `name` is authoritative; reserved names and aliases are refused. Missing or invalid records leave Rat King off, even if the provider sets `RATKING_PRINT_NAME` or the transcript came from an enrolled parent. Resume uses the same record; a fork needs its own. Clean shutdown releases the lease but does not retire the name. This is an enrollment check in Pi, not isolation from another process running as the same host user.

## Identity and issuer

Keys are P-256 pairs generated on the Pi's host. They are stored in the host secret store (agent-secrets) as `rat_king_fleet_agent_<label>_identity`, passed to `secrets add` on stdin, never in argv or logs. `<label>` is the name with `/` replaced by `.`. Existing secrets are reused and never rotated; their DID wins over the template. Reserved names are never minted; their secret must already exist on the host to read or send as that name. A reserved recipient needs no local secret. Its public document comes from the configured `documents`, the local directory, or a mailbox `getPeerDocument` lookup when neither has it. Aliases resolve to the canonical reserved name and DID.

Registration goes through one service, `Issuer.ensure(name, publicDocument) → did`. `issuer` takes one of two shapes.

`{ "endpoint": "https://mailbox.example.invalid", "host": "<host identity secret>" }` is the service issuer. It leases the host's identity JSON from the host secret store and calls the mailbox's `identity.register` with a service-auth JWT signed by the host key. The operator must first enroll that host (`mailbox enroll-host`). The issuer derives the DID from the name with its own template, so `didTemplate` must match the server's. A refusal (`NameTaken`, `NameReserved`, `Forbidden`) fails provisioning with that code. With this issuer, `list` also pages the issuer's directory and records names that are not yet local, so their documents resolve for sending. Local entries are never replaced.

`{ "command": [...] }` is the command issuer. It writes the public document to a private temporary file, runs `<command> register --did <did> --document <file>` and records the name in the directory. Point it at a mailbox CLI built from this repository; bundles without `register` refuse. The operator key stays with that CLI. A later issuer can replace the layer without changing callers.

## Sent mail

Pi keeps acceptance metadata in the [shared receipt ledger](../ratking-client/README.md#acceptance-receipts). It does not save a plaintext sent-message history there. Encryption protects the envelope, not tool arguments or messages in session transcripts. Read local receipts with `ratking sent --as <sender> --to <recipient>`.

## Reader

On `session_start` the extension claims its name, ensures its identity and runs `@rat-king/mailbox-client`'s leased consumer for its DID. Failures retry with exponential backoff capped at 30 seconds and show in `status`; they are never fatal. On `session_shutdown` the runtime is disposed, which releases the lease, so a successor Pi acquires it at once.

Each inbound message is injected as a visible `ratking_message` with sender, body, id and a reply hint naming this tool, except program-to-program data and lexicon records. The transcript renderer defaults to one line with the sender label or name, first body line and message id. CC, reply and unverified markers remain visible. Pi's expand toggle (`ctrl+o`) and the model show the full body of standalone quiet direct mail. Quiet direct bodies also stay whole inside a mixed digest. The preview budget applies only to cc: up to 4,000 body characters per copy and 16,000 across the batch. Encrypted copies and plaintext copies that cannot be read back render whole, separately if they do not fit the digest. The reader stages signed plaintext cc bodies over 4,000 characters before display; shorter copies that don't fit the batch budget stay whole outside the digest. `ratking({ action: "read", id })` and `ratking read <id>` recover that entry, and a separate field records whether the mailbox confirmed the ack. The private journal holds at most 64 plaintext messages and 256 KiB per reader. On access it prunes entries and moved-aside corrupt journals after 24 hours. It never stores encrypted mail. The handler checkpoints the event's `seq` before ack, so a restarted reader does not replay acked mail. While the reader holds its lease, sends carry the lease fence, as the mailbox requires.

A message shown half an hour or more after it was sent says so below its header lines: how long ago and when it was sent, read from its id and so from the sender's clock. A digest names each late message by id.

The payload is `{ from, body, kind?, replyTo?, summary?, label?, to?, cc?, thread? }`. It carries no session id: whoever holds the name's lease reads its mail. A sender name is verified when the directory maps the signed sender DID to it, or when the claimed name derives that DID through the template or reserved table.

A reader with no cursor saves the first mailbox head it sees (`throughSeq`) before trying for a lease. Mail that arrives while it waits takes the normal route. After winning the lease, Pi can show one local list of earlier waiting letters per session. Pi can keep receiving mail while the list waits for a busy turn to finish. It confirms the list only after it appears in that session and only under the original lease. An existing cursor, including zero, does not start a search. T3 and MCP use their own positions. Older hosts without display confirmation still start at the head without a list.

The list has up to 20 entries, direct questions first, then up to 100 more question IDs grouped by sender. A count and `ratking inbox` point to the rest. Only the IDs actually recorded in the displayed session message count as listed. Listing does not forward, acknowledge or mark a letter read. Run `ratking inbox --hold` to take mail when no other reader holds the lease. On the next start, Pi puts questions it only counted before questions it already showed. Questions still count even when their IDs no longer fit. A confirmed entry does not start another turn. Listing does not track whether someone replied.

Retries come in full until acknowledged. Pi keeps retries with a delivery receipt at or before its first startup head local and flags withheld forwarding in the handoff. It reuses the saved recovery boundary across restarts while old retries remain. Incoming records still update claims, close handled entries and unfold relayed letters. Later deliveries still route normally, even when retried. There is no total retry limit. Each poll reads at most 1,000 events, then the reader continues until it catches up.

If the store loses only the list confirmation after a newer letter was read, the older letter can still be unread and no alarm comes. A later start can show it again, but a reader that never restarts cannot repair the missing confirmation.

A message the server refuses to deliver or ack with `InvalidTransition` (already acked, expired or otherwise settled) is skipped and the cursor moves past it.

A message that cannot be opened is set aside: the reader writes `state/quarantine/<label>/<seq>.json` with metadata only (`seq`, `messageId`, `senderDid`, `reason`, `at`, and `lookupDid` for mail sent with a pass; never the body or ciphertext), skips the message without deliver or ack, and moves the cursor past it. If the sender's key is unknown, the reader first looks up the sender's document through the mailbox's `getPeerDocument` and opens the message again. When that lookup gets no answer, the message waits: the reader looks the sender up again after 30 seconds, then ever more rarely, at least every 10 minutes, for at most eight senders per half minute. Once the message opens, it is delivered like new mail and its file is removed, so it can appear after newer mail. A damaged message, or one whose sender the directory doesn't know, gets one more try at each start of the reader. A reader holds at most 150 waiting messages; it asks the mailbox to offer the rest again at the next start. A message waiting for a lookup doesn't count as mail in hand, so a desk that sleeps when its inbox is empty can sleep during an outage and gets the message at its next start. The agent hears about messages that can't be opened with the next mail it is shown, never by a turn of its own: the three newest with the reason and the claimed sender, whose signature nobody has checked, then the total. A message whose sender can't be looked up is named only after ten minutes. Each one is named once; `state/unopened-told/<label>.json` remembers which. `status` shows the quarantine count and the latest entry. Each name keeps only its 200 newest records.

The readers that follow a name for another program, the T3 relay and the MCP server, set such a message aside in the same folder and go on with the next one; a message that can't be opened never stops them. If the lookup itself fails, because the mailbox is unavailable, refuses it or gives no answer, they keep the message and try again up to 15 times over about five and a half minutes, while later mail waits. After that they mark it delivered and set it aside, so its sender sees it as delivered although nobody has read it yet. The mailbox offers a delivered message without an ack again to every new lease, so the message comes back when the reader next starts, not as soon as the lookup works. If marking it fails, the reader fails and starts again instead of passing it. They wait this long only for the first three senders they can't look up. The relay still delivers mail with a bad signature, an unknown sender or no signature as unverified. The MCP server sets it aside.

A decrypted JSON object with a string `$type` that is not a Rat King message payload is delivered on `ratking/record` only, never injected into the model, except a verified desk relay received by its configured EA. Records use the same sender verification, checkpoint and ack path as messages. Other decrypted bodies still follow the raw-text message path.

### Same-host distill successors

A linked child uses a distinct Pi session ID, its parent's `parentSession` link, the same explicit `RATKING_NAME`, and `RATKING_SUCCEEDS=<parent session id>`. It reuses the existing trusted identity configuration. It never mints a missing successor key or presents the parent's saved lease fence. The parent must release its lease or let it lapse before the child can acquire a fresh generation. Ordinary saved fences are session-bound, so a restarted parent cannot adopt its child's fence. A fork without the successor signal still derives its own identity.

Pending state comes from private per-name local journals, not transcript text: outbound asks in `state/asks/<name-label>.json` and inbound threads in `state/threads/<name-label>.json`. Inbound metadata includes answered state and reply/thread references. Open inbound asks are not evicted by the closed-thread history limit. Both journals reload after lease acquisition, before the reader becomes live. Normal mailbox intake resumes from the shared cursor and folds in arrivals during the handoff without resending asks.

The reader saves consumed sender/message ID pairs and signed turn keys in `state/reader-journals/<name-label>.json` before mailbox acknowledgment. It restores that dedupe state before consumption. A per-name filesystem lock fences checkpoint writes: an older generation or a different session at the same generation is logged and ignored, so late parent shutdown cannot overwrite the child's checkpoint or block shutdown. Completed acknowledgments are not shown again, including a new envelope carrying a previously consumed turn. The display and journal are not one transaction: an abrupt crash between display and its durable acknowledgment can still replay that display. A coordinated pivot must stop the parent and finish its shutdown hooks first.

A missing checkpoint, changed name, DID or public-key reference, or checkpoint belonging to an unrelated session leaves the linked child send-only. It does not reset the checkpoint or start a replacement reader. After the first complete mailbox catch-up, `state/pivots/<name-label>-<generation>.json` records both session IDs, name, DID, parent/new lease generations, pending ID sets and counts before/after. Its source is explicitly `local-journals+mailbox-inbound-events`. Changed sets expose intervening mail rather than claiming an unchanged snapshot.

This is a same-host mechanism and test surface, not cross-host state transfer. Parents from older versions without a reader checkpoint cannot prove a pivot. Live pivots remain off; this change adds no launcher, restart policy or deployment authority.

### Retry measurement

The private `state/readers/<name-label>.json` heartbeat includes an optional `retries` object. The same publish writes `state/readers/retries/<pid>.json`, so processes contesting one name cannot overwrite each other's measurements. Normal shutdown removes this process snapshot; a crash can leave it behind. The retry report reads this subdirectory, while the existing alarm collector still reads only the top-level name heartbeats. It holds at most 60 name/window buckets per process, each aligned to a 60-second epoch boundary. Counts never reset inside a bucket. Crossing a boundary preserves the previous bucket. Capacity eviction increments `evictedEvents`; process exit or reader shutdown can lose unpublished counts, so this is measurement, not an audit log.

The closed counter vocabulary records acquire outcomes (`Ok`, `LeaseHeld`, `MailboxUnavailable`, `Timeout`, `Other`), renew failures (`LeaseHeld`, `MailboxUnavailable`, `Timeout`, `LeaseExpired`, `LeaseMismatch`, `Other`), consume reconnects and send retries. Consume reconnects include both reader supervision restarts and socket reconnect attempts, excluding each initial start. Send retries count additional envelope submissions, including lease-fence adoption, not user tool calls. Counters contain no message content or arbitrary error text. They publish with the existing heartbeat, normally every minute and on reader state changes. No flag, endpoint or server update is needed; clients adopt the change on their next start.

Read collected heartbeat directories or JSONL emitted by `reader-heartbeats.py`:

```sh
python3 stacks/nest/reader-retries.py ./host-a-readers ./host-b-readers \
  --since 2026-01-01T00:00:00Z --until 2026-01-01T00:10:00Z --top 20
python3 -B -m unittest stacks/nest/test_reader_retries.py
```

Each input directory identifies a host. For merged JSONL, add an invented or private `host` identifier to each outer record before merging. Repeated snapshots are deduplicated by host, PID and process start, using the newest heartbeat. The report sums only retained, complete buckets inside the requested interval, ranks process/name rows by total events, and shows interval-average and peak one-minute rates. Missing old clients, deleted heartbeats, partial boundary buckets and evicted history are not zero activity. Keep a snapshot shortly after the restart window; this command is not a historical archive merger. Rollback is the prior client bundle on the next Pi start; old readers ignore the optional heartbeat field.

## Staff relay

Opt in at reader start with this `pi.json` field:

```json
"relay": { "name": "switchboard", "to": "switchboard/ea", "mode": "copy", "fallbackMinutes": 10 }
```

Set the same `relay` field on the desk and EA. Only the reader whose own name equals `relay.name` forwards mail; `relay.to` accepts verified desk relays for model delivery. Other names ignore this config. The desk keeps its identity and key. Staff has its own identity. `copy` injects each text message normally and forwards it asynchronously. A verified message from `relay.to` bypasses forwarding. Data and other lexicon records keep their existing event-only paths.

The forwarded signed record is `{ $type: "sh.mschf.ratking.relay#message", id, from, did, verified, kind, body, replyTo, summary, label, cc, encrypted, ccNames?, copy?, quiet?, expiresAt?, to?, thread?, via? }`. Nullable text fields use `null` when absent. Older readers ignore the new optional fields. `id` is the original message id, not the relay envelope id. The original encryption state controls the relay envelope: plaintext stays plaintext; encrypted stays encrypted. Forwarding uses the same sealed-envelope bounded retry as ordinary sends. Failure logs without dropping the original.

`front` saves originals in `state/relay/<name-label>.json` before mailbox ack and suppresses their injection. Verified staff confirms with `{ $type: "sh.mschf.ratking.relay#handled", id: "<original id>" }`, sent as a record to the desk. A failed forward or expired deadline injects the original with `[staff did not handle]`, even if it previously settled an ask waiter; a restarted Pi no longer has that waiter. A one-second sweep handles deadlines; startup recovers overdue pending mail before consumption. Only a verified staff envelope can settle pending mail. Journal files and their directory are private (0600/0700). Malformed journals fail closed and retry, never reset themselves.

The desk records every original in its thread store before routing, as it does for any inbound mail, so `reply` with `replyTo: <original id>` works from the desk even though front mode never injected it. Reply-all reaches the original sender, `to` and `cc`, never the EA unless the original named it. On start, the desk also seeds its thread store from the front journal, so it can still reply to originals received before a restart.

The desk closes loops itself. When its `reply` to an original is accepted, that original is marked handled. When any accepted `send`, `ask` or `reply` names the sender of a pending original in `to` or `cc`, every pending original from that sender is marked handled. Either way the fallback never injects `[staff did not handle]` for it. A journal write failure here is logged and never fails the send.

### Outbound copies

`"copyOutbound": true` makes the desk copy each of its own `send`, `ask` and `reply` messages to `relay.to`:

```json
"relay": { "name": "switchboard", "to": "switchboard/ea", "mode": "front", "fallbackMinutes": 10, "copyOutbound": true }
```

The copy is `{ $type: "sh.mschf.ratking.relay#outbound", id, to, cc, kind, body, replyTo, summary, thread, encrypted }`, sent as a record after the original is accepted. `id` is the sent message id, `to` and `cc` are its recipients, and `replyTo` and `summary` are `null` when absent. The copy uses the original's encryption state. It runs in the background: a failed copy is logged and never fails or delays the send. A message already addressed or cc'd to `relay.to` is not copied. Relay forwards, handled confirmations and partially delivered sends are not copied. Only the reader named `relay.name` copies.

### EA integration

The EA needs only pi-ratking, not a `ratking/record` consumer. When its own name is `relay.to`, the reader accepts a relay record only from a verified `relay.name`. It projects the original sender, label, verification flag, id, summary and body, remembers that original for replies, and injects a visible turn-starting message. The compact view adds `via switchboard`. The original verification flag is the desk's attestation, not a second original-sender signature. Wrong senders and other records stay on the record-event path and never become model mail.

The reply hint uses the original id and `replyAll: false`, so the EA answers the original sender directly. `reply` links that original id, preserves the thread root, and defaults to the original encryption state. In front mode a successful reply also sends a `sh.mschf.ratking.relay#handled` record to the desk. If the reply was accepted but that confirmation fails, the tool reports partial delivery and tells the EA to retry only `handled`, not the answer.

An outbound copy from the verified desk reaches the EA's model as silent context: a `ratking_message` sent with `triggerTurn: false`, marked `sent by switchboard`, with no reply hint. It is not remembered as a thread, so the EA cannot reply to it, and it never adds the EA to anyone's reply-all. It is not emitted on `ratking/message`.

For work handled without a reply, call `intercom({ action: "handled", replyTo: "<original id>" })` (or the configured tool name). It sends the handled record to the verified desk DID stored with the original, using the original encryption state. It refuses unknown ids, ordinary mail and a changed desk DID. The explicit handled action is also available in copy mode; automatic confirmations run only in front mode. A direct EA reply does not settle an `ask` that names the desk's DID: it arrives as normal mail from the EA. The strict asked-DID waiter rule is unchanged.

Custom producers can still emit `ratking/send` with `{ requestId, to: record.from, body: answer, replyTo: record.id, replyToDid: record.did, thread: record.thread ?? record.id, encrypt: record.encrypted, summary }`. `replyToDid` selects a direct reply-link path without local thread lookup. Ordinary EA replies do not need this bridge.

The routing model covers generated inbound, handled, failed-forward, clock and restart commands. The EA model covers verified-desk admission, wrong sender/receiver rejection, original-field projection, direct reply hints and compact via markers; removing model delivery falsifies it. The recipient-view test also checks a turn-starting EA message, an encrypted original-id reply to the sender, and its automatic handled record. Removing startup recovery falsifies the property on an overdue original. Completed-command restarts are covered. An abrupt crash between Pi injection and its journal checkpoint can replay that injection: Pi has no transactional/idempotent injection port. Terminal journal entries remain to deduplicate recovered originals; journal compaction is not implemented. The accepted policy is at-least-once across abrupt crashes and exactly-once after completed operations: replay is preferable to losing mail. `front` remains a later desk-controlled config change. To disable front routing safely, switch to copy while pending originals recover, then remove the config only after the pending set is empty. Removing the config or reverting the reader before draining pending mail would strand already-acked originals.

## Scheduled drain

`nest drain --as <identity-secret>` prints pending mail as JSONL without acknowledging it. Consumers ack after successful processing. See [drain and ack](../../stacks/nest/DRAIN.md) for lease fencing, batch limits, consumer execution and exit codes.

`acceptedAt` is server admission time, taken from the initial message receipt’s `recordedAt`. It is absent on mail admitted before server commit `3f3430a`. Later receipt transitions record their own time without changing admission time. Drain never substitutes sender time, a later transition time or its own clock.

## Typed agent-graph records

`intercom({ action: "record", to: "acme/desk", type: "sh.mschf.agentgraph.checkin", record, summary? })` validates content before sealing or contacting the mailbox. The supported types are `sh.mschf.agentgraph.checkin`, `sh.mschf.agentgraph.plan` and `sh.mschf.agentgraph.outcome`. Content may omit `$type`; if present it must match `type`. Unknown top-level keys are refused, with the offending key and allowed set. Other decode failures name the failing path. Refusals start with `NOT SENT: InvalidRecord.`

Records travel as `kind: data` with `$type`. Check-in summaries default to `check-in ask: <project> <goal>` for ask and `check-in: <project> <goal>` for fyi, bounded to 280 characters. Plans show verdict and packet count. Outcomes cover work done outside Muster only. Known records appear compactly in Pi and as typed, fenced JSON for the model; unknown types keep their existing event-only path.

Scripts use `nest send --as acme-identity --to acme/desk --record checkin.json --type sh.mschf.agentgraph.checkin`. `--summary` is optional for records. File decoding uses the same validator before identity lookup or network access. Invalid records exit 2.

**Drain never acks. The consumer acks on success and on Mischief `ReplyRefused`.** Since Mischief `7198ad0`, `ReplyRefused` means stale or duplicate, so it is terminal. Retry other processing failures without acking.

The content seam is pinned to Tin-Tin's `prototype/src/checkin.ts` at `53702c1`, Effect 4.0.1. This pin supersedes `f0c5a59`: the source now uses opaque machine identifiers (`^[a-z][a-z0-9-]{0,31}$`) rather than inventory names. `test/fixtures/agentgraph.json` records the full commit, source SHA-256 and unmodified JSON Schema exports produced with `Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" })`. Alignment has no transforms or exclusions. The properties reconstruct those exports and compare generated valid and corrupted cases against independent lexicon codecs, including the invented identifier `host-a`. Update the pin only after agreeing a content change with the source owner.

## Tool

The tool takes pi-intercom's parameters. `send`, `ask`, `reply`, `handled`, `pending`, `list`, `status`, `attention` and `retire` work. `ask` returns `✓ asked <party> · <id8> · sealed` (or `not sealed`) after admission; the turn does not wait for an answer. The reader saves the id, recipient, summary and send time in a private `state/asks/<name-label>.json` journal before admission. A reply whose `replyTo` names the ask and whose signed sender is the asked DID wakes the asker with `woken: reply`. Its model content names the original ask id and quotes its summary. Display acknowledgment closes the pending ask; receipt alone does not. Restarting the reader restores pending asks before mailbox consumption. `pending` lists inbound unanswered asks and outbound open asks separately, including outbound age and deadline.

Set `dueBy` to a Unix timestamp in milliseconds to request one quiet no-reply nudge at the next turn after the deadline. The reader checks deadlines on startup and every minute. The ask remains open for a late answer. There is no deadline by default. Only scripts that need to block should use `wait: true` with `timeoutSeconds` between 1 and 600 (default 600). An explicit wait returns the answer or a `NoReply` error at its bound; timeout leaves the durable ask open. The normal agent workflow uses the async default. Replies to tracked asks and no-reply notices stay with the asker even when it has front relay routing enabled.

Journal writes are atomic and malformed journals fail closed. The mailbox and Pi display are not one transaction: an abrupt crash before admission can leave a pending entry with no accepted envelope, and a crash after checkpointing a nudge but before Pi queues it can lose that notice. Completed operations preserve pending state and suppress repeat nudges across restarts. Closed entries remain in the journal; compaction is not implemented.

`handover`, `cancel`, `cwd` targeting and `openProjectPaneIfMissing` are refused with a clear error. A send the mailbox refused returns `NOT DELIVERED: <code>`, with no fallback.

A send, ask or reply the mailbox could not confirm (unreachable, 5xx, no answer within a request deadline) is not lost. Its sealed envelope (still encrypted when the send was) waits in `state/outbox/<name-label>/`, in 0600 files under a 0700 directory, and the tool says `queued: will deliver when the mailbox is back`. The reader replays the outbox in send order every 2.5 to 5 seconds, jittered, backing off to every 7.5 to 15 seconds while the mailbox still refuses. A later send replays it first, but at most once per 2.5 to 5 seconds for each name on the host; in between, new mail parks behind the backlog without an attempt. Every replay uses the original message id, so a send the mailbox took but never acknowledged lands once. A replaying process claims each entry by renaming it first and reads it only under its own claim, so two processes never submit the same entry at once and a read that fails while another process holds the entry never drops it; a claim whose process died, or that is older than two minutes, goes back to the queue, and the mailbox dedupes the rare second submit by message id. An entry that cannot be read under the replayer's own claim moves to `state/outbox-failed/` as `<entry>.unreadable` with an error log, kept for review. A send the mailbox refused never replays: if its outbox file cannot be removed, a settled marker under `state/outbox-settled/` tells every replay to skip it. If the outbox cannot be written at all, an unconfirmed send fails loudly with `NOT DELIVERED: Uncertain` and `status` says the outbox is unreadable. After two hours an unconfirmed envelope leaves the outbox with a `DELIVERY UNCONFIRMED` notice. Check the mailbox before resending. That notice, the `NOT DELIVERED` one for a letter refused on replay, and the file in `state/outbox-failed/` name the letter's summary; for an encrypted letter they say only that it was encrypted. The notice wakes the sender if the letter would have woken its reader. For a quiet letter or a cc it waits for the next turn. `status` and `pending` distinguish accepted mail awaiting local receipt repair from queued mail and expired attempts. Credential, validation and mailbox refusals never queue. An ask may park while the reader is retrying; its reply waits in the mailbox.

## Presence

After the mailbox accepts a `send`, `ask` or `reply`, the reader asks the mailbox's `getPresence` whether anyone holds the primary recipient's lease. When nobody does, the result gains one line: `No reader holding this name since 14 h ago (<time>); the message waits in its mailbox.`, or `No reader has ever held this name; …` for a name nobody has ever read. The mail is still delivered durably. An explicit blocking ask that times out carries the same line in its `NoReply` reason. Presence is cached for 30 s per recipient DID. A failed, malformed or slow lookup (over 2 s) adds no line and never fails or delays the send beyond that bound.

## Retirement

A retired name refuses new mail on the server, so every host gets the same answer: `NOT DELIVERED: Retired. <name> was retired at <time>; current row is <successor>.` Retry is pointless; send to the successor. Replays of mail admitted before the retirement still return their original receipt.

Two ways to retire:

- `intercom({ action: "retire", successor?: "<name>" })` (or the configured tool name) retires this Pi's own name, signed by its own identity, then stops the reader and releases its lease like `ratking/retire`. Later sends from this Pi are refused until the next session start.
- The mailbox CLI retires any name with the fleet operator key (`RAT_KING_OPERATOR_IDENTITY`), from any host whose `RAT_KING_ENDPOINT` reaches the fleet mailbox that serves the Issuer DO. Muster's close and relaunch paths call it, because a closed row's Pi is gone. See the [mailbox CLI](../../apps/mailbox/cli/README.md#name-retirement).

```sh
mailbox retire --name <project>/<row> --successor <project>/<row>-2
mailbox retire --name <project>/<row>
mailbox unretire --name <project>/<row>
mailbox retired
```

The answer to a retirement also says what the name leaves unread: `3 letters left unread: 2 from alpha/desk, 1 from switchboard.` It names senders only, never subjects or text, and at most 20 of them. It counts every letter nobody acknowledged: those no reader took, those a reader took but never showed, such as quiet copies held for a digest, and those only named in the list at a start. A new session under the old name would get the same letters. Expired letters and those a delegate has don't count. If a Pi died between showing a letter and acknowledging it, that letter counts too. `Unread letters couldn't be counted.` means the mailbox gave no number within 3 seconds, holds more than 10,000 or runs an older release; the name is retired all the same. To read what is left, start a session under the old name: it takes the lease and clears the retirement.

The server accepts `retire` and `unretire` from the operator key, the name's own identity or the host that registered it. The CLI signs with the operator key; the in-Pi `retire` action signs as the name itself.

The name's own identity acquiring its lease clears the retirement in the same transaction, so a Pi or Muster restore under the same name just works. A retired reader that keeps renewing does not clear it; only a new acquisition does.

Pi keeps the first tool registered under a name and silently drops later ones. While pi-intercom is loaded, keep the default name `ratking`. After pi-intercom is removed, set `"toolName": "intercom"` or `RATKING_TOOL=intercom`.

## CC and threads

`send`, `ask` and `reply` accept `cc: ["name", ...]`. The reader resolves all recipients before sending, canonicalizes names, deduplicates names and DIDs, and removes itself from cc. Each recipient gets its own signed envelope containing the identical payload: `to` names the primary recipient, `cc` lists the additional recipients, and `thread` is the first envelope's id for a new conversation. Envelope ids differ; the shared thread root does not. No server, lexicon or signature format changes are involved. Old message decoders drop the new payload fields.

`to` is for whoever must act and wakes them; `cc` is for whoever should know and gets a quiet copy that does not wake (an ask's copies still wake). The receipt lists each recipient's wake level, and each inbound header names its reason: `woken: to|ask|reply`, `quiet: cc`, `held: cc digest` or `held: digest`. For a quiet copy, the receipt also says when its reader last acknowledged mail and how many quiet messages have arrived since, if the oldest of those has waited over two hours. The mailbox gives these figures only to names from its own issuer, never to an outside sender.

The receipt of a send, ask or reply also says `Sealed.` or `Not sealed.`, from the envelope that left, so it covers the encryption default too. On the reader's side the line above a letter says `sealed` only when its sender is verified, the letter arrived encrypted, and a relay or router that forwarded it got it encrypted too. If the relay got the letter sealed and sent it on open, there is no word either, in Pi and in `ratking inbox` alike. A letter without the word may still be encrypted. The word stands before the letter's text, and an unverified sender's text starts with `> ` in digest rows as well. In one-line rows (digests, Pi's screen, `ratking inbox`) the word is only a hint, because a verified agent chooses its own summary and label: go by the receipt and by the letter itself.

Only the sender's own `quiet: true` makes a message quiet. A reply never takes it from the message it answers, so a plain reply to a quiet note wakes. When a quiet `send` or `reply` reads like it asks for something, the receipt says so, because its reader won't wake to do it.

A `send`, `ask` or `reply` whose message or summary addresses a cc'd name (`@name` or `@row`, or a line starting `ask for`, `question for` or `asked of you:` with that name) is refused before sealing as `AskAimedAtCc`, with the corrected call; pass `ccOnPurpose: true` when the quiet copy is meant. `ratking/send` events skip this check.

A `send` isn't tracked: nobody is reminded if no answer comes. So a loud `send` that reads like a request still goes out, and its receipt ends with "This reads like a request. A send isn't tracked; use ask if you need an answer." It counts when the summary, the start of a line or the last sentence puts a question to the reader or says `please send me`, `please confirm` and the like. It doesn't when the letter says no answer is needed, or the wish only holds in some case (`if it fails, please tell me`). Only the first 20,000 characters are read.

A `send`, `ask`, `reply` or `record` carrying a credential in its message, summary, attachments or record is refused before sealing as `SecretInMessage`, encrypted or not. The refusal names the field and kind, never the value, and points to a secret reference (its secret-store name, `sc fetch`). `allowSecret: true` with `encrypt: true` is the deliberate sealed hand-off; it is logged without the value. See the client's secret guard.

Pending asks match only the primary recipient's signed reply; cc recipients do not close them or settle an explicit waiter. `reply` defaults to reply-all: the received message's sender, `to` and `cc`, minus this reader. `replyAll: false` answers only its sender. An explicit `cc` adds names to either, each once and with a quiet copy. The reader stores participant fields and the root in `threads.ts`, including replies that settled an ask. Replies preserve the root and link the specific received envelope with `replyTo`. Older messages without participant fields remain sender-only. The compact header renders `cc: a, b` inside the existing four-line budget; long headers are clipped to the terminal width.

Each envelope retains the existing bounded retry with its own id. If admission fails after another recipient accepted, the tool reports `PARTIAL DELIVERY` with accepted names and ids; it does not pretend nothing was delivered. An unknown primary recipient fails before any envelope is submitted. An unknown cc name is skipped, the rest still go, and the receipt says `CC skipped` with that name. A successful result returns the primary receipt. This is not an atomic group send. Thread records remain limited to 200 received messages in this Pi runtime; they are not persisted across restarts.

The reply-all model uses generated thread records and reply policies. Removing self-exclusion falsifies it, including sender-only replies to yourself. The transport property opens both envelopes, verifies identical bodies and the primary-id root, checks encryption and recipient deduplication, and proves unknown-cc preflight sends nothing.

## Events for other extensions

- Emit `ratking/send` with `{ requestId, to, body, kind?, encrypt?, cc? }`, or `{ requestId, replyTo, body, kind?, encrypt?, replyAll? }` to answer a received message. Replace `body` with `record: { $type: string, ... }` to send a JSON lexicon record. Exactly one of `body` or `record` is required. Records are sealed as-is, without the message wrapper, and default to encrypted; `encrypt` overrides encryption per send. Message bodies keep the configured encryption default. `kind` is `message`, `ask` or `data`; `data` is for program-to-program traffic: the recipient gets it on `ratking/message` only, never in the model's context. Records carry their own fields; `kind` adds no wrapper or record field. `replyTo` links the envelope to a received message or record. A trusted relay integration can also supply `to`, `replyToDid` and `replyTo` to send directly to the original sender without a local thread lookup; `replyToDid` without `replyTo` is refused. Optional `thread` preserves the relay's root; `summary` supplies the message summary. A malformed request that still has a `requestId` is answered at once with `not-delivered`. The extension emits `ratking/send:result` with `{ requestId, status: "delivered", id, seq, to, presence? }` or `{ requestId, status: "not-delivered", code, reason }`.
- `ratking/record` carries inbound lexicon records: `{ id, from, did, verified, record, replyTo? }`. It never settles a waiting text ask. A verified relay addressed to the configured EA instead takes the original-message path, with model injection; it is not emitted as a raw record event. A valid Rat King message payload takes the message path even if it also has a `$type`.
- Emit `ratking/status` with `{ requestId }`. `ratking/status:result` answers with `{ requestId, name, did, reader, leaseGeneration?, leaseUntil? }`. `reader` is `live`, `acquiring`, `retired`, `off` or `send-only`. Live readers include their lease generation and expiry. `name` and `did` are null when no identity is available, including after retirement. Provisioning, retries and refusals report `off`; lease acquisition reports `acquiring`.
- `ratking/message` carries every inbound message: `{ id, from, did, verified, body, kind, replyTo, cc, ccNames?, to?, thread?, settled }`. `cc` remains the legacy boolean marker; `ccNames` carries the signed participant list. `settled` is true when the message answered a waiting ask.
- Emit `ratking/retire` with `{ requestId? }` when another session has taken over this Pi's name, for example once a restart handover commits. The reader stops and releases its lease while the Pi stays up, so a lingering old process can't ack mail its successor should read. The extension answers on `ratking/retire:result` with `{ requestId?, status: "retired" }`. Later sends are refused as retired until the next session start. Shutdown also waits up to 2 s for the lease release.

`ratkingExtension({ layer, facts, tool })` builds the extension against a `PiHost` port (events, tool and message registration, session start and end). The default export adapts Pi's `ExtensionAPI` to that port with the production layer; tests drive the same factory with Pi's `createEventBus` and a fake mailbox.

## Limits

- A host without an issuer can use only names with existing secrets and directory entries.
- The issuer directory lists only names registered through it. Names registered with the command issuer are invisible to it.
- After a cursor loss, the earlier-mail list is not proof of reading. Check `ratking inbox` if no list appears or a count remains.
- A quarantined message stays unacked on the server until it opens. Until then its sender sees no delivery, except where the T3 relay or the MCP server marked it delivered to get it again, and nothing tells the program behind a T3 relay or MCP server that one was set aside.
- Registered DID documents have no revoke route.
