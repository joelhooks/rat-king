# @rat-king/ratking-client

The client core: everything a Rat King name does that is neither Pi nor a terminal. Pi's extension, the `ratking` CLI and scripts are thin shells over it.

It holds the `RatKing` service (`send`, `ask`, `reply`, `handled`, `pending`, `list`, `retire`, `status`, `attention`, and the reader loop `run`) and the `Inbox` service the CLI uses (`locate`, `attach`, `peek`, `hold`, `holder`). Config (`config.ts`), name and DID rules, the directory, secret store, issuer, payloads, relay, threads, asks, `attend` and the literal-prompt renderer (`prompt.ts`) live beside them. Every surface projects these contracts; none re-implements them.

Core imports no Pi package and no terminal code. Provider implementations sit behind `Issuer`, `SecretStore` and `Directory`.

## Lease rules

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

A hit fails `NotDelivered` with code `SecretInMessage` and `secret: { field, kind }`, never the value. Encryption does not lift the refusal, because the receiver's transcript keeps the plaintext. `allowSecret: true` passes a deliberate hand-off only together with an explicit `encrypt: true`; otherwise the send fails `SecretOverrideUnsealed`. An allowed override logs a warning with the field and kind, never the value. The sender's own local sent record still keeps the plaintext. Internal relay copies and forwards of mail that was already accepted are not re-checked.

## Sharing

`sendingOptions` (`compose.ts`) turns the shared `summary`, `encrypt`, `ccOnPurpose` and `allowSecret` inputs into send options and the summary lead. The Pi tool and the CLI both call it, so the same send puts the same bytes on the wire. `apps/ratking-cli/test/wire.test.ts` proves it.
