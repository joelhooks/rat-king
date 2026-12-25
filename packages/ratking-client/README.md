# @rat-king/ratking-client

The client core: everything a Rat King name does that is neither Pi nor a terminal. Pi's extension, the `ratking` CLI and scripts are thin shells over it.

It holds the `RatKing` service (`send`, `ask`, `reply`, `handled`, `pending`, `list`, `retire`, `status`, `attention`, and the reader loop `run`) and the `Inbox` service the CLI uses (`locate`, `attach`, `peek`, `hold`, `holder`). Config (`config.ts`), name and DID rules, the directory, secret store, issuer, payloads, relay, threads, asks, `attend` and the literal-prompt renderer (`prompt.ts`) live beside them. Every surface projects these contracts; none re-implements them.

Core imports no Pi package and no terminal code. Provider implementations sit behind `Issuer`, `SecretStore` and `Directory`.

## Lease rules

- A message belongs to its sender and its id together, because two senders can use the same id. A message shows its real id. It shows its own id, `<real id>@<sender DID>`, if another listed message has the real one, if this session or T3 thread was already shown that id for someone else, if we used that id for a question of our own, if it is dated in the future, or if it can't be verified. No mailbox id can contain `@`, so nobody can send mail that takes an own id. Replies, acknowledgements, forwards and sent records always carry the real id.
- An id that more than one sender used is refused (`AmbiguousId`, nothing sent or acknowledged), and the refusal lists each message's own id. Someone whose message can't be opened counts too. An own id always means that message. A reply may name the person with `to` instead, if they used the id. The recipient is never guessed.
- The reply list keeps the last 200 closed messages and every open ask, and saves how far it has dropped. For an id from before that point, a reply asks the mailbox who used it; without an answer within 3 seconds it needs `to`. Forwarded mail is in the front desk's mailbox, not ours, so a reply to an id older than the last forwarded mail dropped always needs `to`. Pi, the T3 relay, the command line and the MCP tools share these rules.
- `send`, `ask`, `reply` sign with the name's key and never take its lease. A send while a reader holds the lease carries that reader's fence only when this process is the reader.
- `Inbox.peek` lists with `mailbox.poll` and opens locally. It never delivers, acks, acquires or renews, so it cannot disturb a live reader.
- `Inbox.hold` is the only consumer. It acquires the lease itself first and fails `LeaseHeld`, naming the holder's session, if a live holder exists. Only then does it resume into the leased consumer, ack each message after the caller showed it, and release.

## Secret guard

`send`, `ask` and `reply` run `guardSecret` before resolving or sealing anything. Record sends go through `send`, so records are checked too. The detectors live in `secret-guard.ts`. They scan the body (and, when the body is a JSON object or array, each of its strings), the summary, attachments (the Pi tool checks those before merging them) and every string in a record.

- **Private keys.** A PEM or OpenSSH private key needs its BEGIN line, at least 64 base64 characters of body and the matching END line. A bare header in docs or code passes, and so do PUBLIC KEY and CERTIFICATE blocks.
- **JWKs** carrying `d`.
- **`sk-` keys.** Any internal dashes are allowed (`sk-ant-oat01-`, `sk-ant-api03-`, `sk-proj-`). The tail must be at least 20 characters with lowercase, uppercase and a digit. `sk-or-v1-` keys, whose tails are lowercase hex, count when the tail is high-entropy.
- **Other prefixes:** GitHub, Slack, AWS `AKIA`/`ASIA`, Stripe live keys, Slack webhooks.
- **Labelled values.** A value directly after a key-like label (`token=`, `password:`, `client-secret:`) counts when it is at least 20 characters with a digit and a letter and at least 3.5 bits of entropy per character. Values shaped like identifiers are exempt: pure hex (shas), UUIDs, DIDs and base64 JSON cursors (`eyJ…` without dots).

Nothing matches on length alone. A record that does not convert to JSON fails `NotAttempted` rather than going out unscanned.

A hit fails `NotDelivered` with code `SecretInMessage` and `secret: { field, kind }`, never the value. Encryption does not lift the refusal, because the receiver's transcript keeps the plaintext. `allowSecret: true` passes a deliberate hand-off only together with an explicit `encrypt: true`; otherwise the send fails `SecretOverrideUnsealed`. An allowed override logs a warning with the field and kind, never the value. The client receipt ledger contains metadata only. Pi transcripts and the CLI’s separate local thread history can retain plaintext. Internal relay copies and forwards of mail that was already accepted are not re-checked.

## Acceptance receipts

The client appends one row per accepted recipient to `state/receipts/`, including copies and outbox replay. Each row carries the sender name and session, message ID, resolved recipient name, recipient generation if known, mailbox sequence, acceptance time and ack time. Times are epoch milliseconds. Admission normally reports neither a recipient generation nor an ack, so both read `unknown`. A sender lease or a later presence check is not evidence of the recipient generation. If the mailbox omits its admission timestamp, the client uses the time it saw the acceptance.

A queued envelope keeps the original session. Replay checks the ledger for the same sender, recipient and ID before appending. Old outbox files without a session read as `unknown`. The client syncs each receipt before retiring the corresponding outbox file. A failed write increments `ratking_receipt_write_gaps_total` and logs a warning. Mail that the mailbox accepted stays accepted. When a receipt write fails, the client keeps the outbox entry for repair. The next flush retries only the local write if the client can save acceptance in the entry. If a full disk blocks the rewrite, the client tries to rename the existing file with the sequence, acceptance time, generation and ack time. Neither form expires as unsent mail.

If both the rewrite and the rename fail, the original entry may replay with the same ID. The client logs an error and increments `ratking_receipt_repair_alarms_total` once per process and message ID, either immediately in this case or on the first failed repair at least five minutes after enqueue. Check free space, permissions and the row size limit. Expiry without confirmation means delivery is unknown, not that the recipient missed the message. A crash without a saved outbox entry can leave a gap that replay cannot repair.

The client stores 0600 JSON Lines files in a 0700 directory. Each row uses one append of at most 4 KiB. Writers start a new file each day, at a torn tail or when the next row would exceed 1 MiB. Concurrent appends can carry a segment past that target. On access the client prunes whole segments to 32 files and 32 MiB across all senders, keeping at most 14 calendar days. Readers scan all retained segments and count corrupt rows and incomplete tails. Compare `ratking sent` against the restored mailbox by sender, recipient and message ID. A sequence number alone cannot identify a message. A missing row proves nothing.

## Sharing

`sendingOptions` (`compose.ts`) turns the shared `summary`, `encrypt`, `ccOnPurpose` and `allowSecret` inputs into send options and the summary lead. The Pi tool and the CLI both call it, so the same send puts the same bytes on the wire. `apps/ratking-cli/test/wire.test.ts` proves it.
