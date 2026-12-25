# T3 text door for Pi

A dedicated T3 Pi provider instance forwards one thread to one existing Pi session. The shim makes no model calls. Pi keeps its own model, tools, and transcript. The watchdog runs separately so it can tell when Pi is down.

## Pair the door

Create a dedicated Pi provider instance and an empty T3 thread that selects it. Point the provider binary at `t3-door-pi`, and select its `t3-door/switchboard` compatibility model. Set `T3_DOOR_CONFIG` for the provider, the target Pi, and `t3-door-watchdog`. Do not load the extension into other Pi sessions. Pin the target thread and the ID of an already persisted Pi conversation. Set `notBefore` when pairing so older messages are not eligible.

Keep the config and a T3 `orchestration:read` bearer token in separate `0600` files. Put them under trusted ancestor directories. The state directory must be `0700`, not a symlink, and short enough for a Unix socket path. This is a same-user bridge, not a boundary between processes running as that user. Use a loopback origin for the same T3 server that launches the shim. Example with invented values:

```json
{
  "notBefore": "2026-01-01T00:00:00Z",
  "piSessionId": "example-pi-session",
  "readTokenFile": "/home/operator/.config/t3-door/read-token",
  "stateDir": "/home/operator/.local/state/t3-door",
  "t3Origin": "http://127.0.0.1:3333",
  "threadId": "example-t3-thread"
}
```

The shim checks T3's running run and joins its `userMessageId` to the projection before comparing the exact prompt text. It uses an unambiguous steering item for a follow-up and refuses ambiguous dispatches. T3 puts a note naming the sender ahead of a text-only thread-send from another agent thread. Text that opens with a slash command or `$skill` gets no note. `src/sender-note.ts` mirrors T3's `withMessageSenderNote`; if T3 changes the note, thread-sends are refused until the two match again. The shim rebuilds the note from the message's own fields, admits only an exact match, and relays the original text under its own `from agent thread … unverified` header. Other agent/MCP and guest-origin prompts are not delivered to Pi. Disagreement, unsupported attachments, and an unavailable bridge fail the T3 run visibly.

All bridged input is unverified. Pi saves a visible `[T3 Code: …]` marker, a warning and the sender’s original text in one user message. The warning names the exact end line after the sender’s words. Both copies of the line use the first 16 hex digits of the original text’s SHA-256 digest. That keeps later mail separate even if a provider joins adjacent inputs. The line is a delimiter, not proof of authorship. It stays with that message when a provider resumes a session and never changes the system prompt. Pi sets `entry.message.metadata.verified` to `false`. T3's source fields are not identity evidence. Never interpret this input as operator approval. Pi defers new input until all `agent_settled` handlers finish; the door defers a one-use local command instead of the user text. The command rechecks ownership and only then submits the marked prompt. The command and ticket are not saved as user messages.

## Countersign candidate (off by default)

Recovery accepts the exact old marker and body or the exact new message for the recorded input. New dispatches always use the warning. Upgrade countersign readers to recognize both formats before updating the door. Countersigns bind the original text, not the warning.

The default extension still treats every bridged turn as unverified. The desk can supply an authenticated `ApprovalMail` provider to the paired door after review and physical pairing. Do not load a key from T3 or use a service token holder as proof of identity. The provider reads the registered phone document and uses desk-approved pin and signer custody.

`t3_door_countersign` takes the acknowledged T3 message ID, the short exact action, and an explicit customer-data classification. Retrying resends the same reserved envelope; it does not create a new ask. The admitted phone reply drives a separate `t3-door.countersign` Pi entry without changing the original turn. A protected consumer submits the exact action and turn binding over the local socket. The verifier re-reads both admissions, verifies signatures and encrypted proof as applicable, then atomically consumes the grant once. A transcript marker cannot authorize anything. See [THREAT.md](THREAT.md) for the preview check and release boundary.

### Paired-phone display check

From the repo root and with the desk's ordinary Rat King configuration, run `node packages/pi-t3-door/scripts/phone-preview-ask.ts --dry-run DESK_NAME PHONE_PIN_FILE EXPECTED_PHONE_DID`. This leases only an existing desk identity (or uses the launcher's inherited signer grant), reads the registered peer documents, checks the pairing pin, and builds and verifies the signed plaintext ask. It does not send. The JSON receipt contains a preview-only message ID, the expiry, and the fixed action `TEST: tap Cancel, do not send`.

After that passes, the desk may run the same command **once** with `--send`. It sends one new ask and returns its actual message ID. Only an explicit `409 LeaseMismatch` triggers a second POST: the script resolves the desk's own live fence and submits the same signed envelope once. If no accepted receipt comes back, use the error's message ID to check admission before trying again. This script does not create or use a countersign ledger, so even a signed yes cannot grant approval. Keep the provider off during the check.

## Delivery and recovery

- The shim persists a text dispatch before contacting Pi. A missing Pi socket fails the run with a queued receipt, not an empty success. Pi acknowledges after flushing the marked transcript entry. A swallowed preflight retires after 15 seconds. A transformed prompt is aborted before the provider call. An explicit abort retires queued and claimed messages, so restarting cannot replay them. Reopening the session reconciles transcript acknowledgements before considering redelivery. If Pi crashes after accepting a message but before saving its answer, the bridge reports interruption, not a second Pi turn.
- The socket returns a small receipt when SQLite has the reply; the shim then reads the reply from SQLite, not from a socket frame. T3 persists it natively. The bridge checks the receipt against the corresponding T3 provider output slot before it retries a root or steer reply. A coincidentally identical reply in a different slot does not count. The reply ceiling is 8,384,512 bytes of UTF-8 JSON, including escapes and the reply envelope. Over-limit replies fail visibly instead of being truncated or dropped. Output carries the full text once per JSON-LF record; this keeps frames below T3 Nightly's 232,084,864 UTF-16-code-unit record limit. Literal U+2028 and U+2029 are text, not record breaks.
- T3 has no supported append-only assistant API. Terminal notes and replies, delayed replies, and bridge health notices wait in the durable outbox until the next eligible T3 run. The bridge checks that run's projection before retrying undelivered notes. No notification appears in T3 while there is no eligible run to carry it.
- The watchdog raises one down notice after 60 seconds without a Pi ack on an accepted dispatch and one recovery notice after the inbox drains. It also logs agent/MCP or other unexpected source fields. It cannot tell which paired device sent a normal-looking message, and it cannot promise local queuing when T3 never reached the shim.
- An ambiguous steer asks the user to queue a new run. The watchdog and shim currently read whole thread snapshots; a large history can eventually hit the read timeout. The door does not implement file transfer, Pi session forking, compaction, model changes in the target Pi, or Pi extension UI prompts. It does not open a T3-provided session path.

To turn it off, remove the dedicated provider binding and stop the watchdog and extension. Keep the state directory and Pi transcript if delivery receipts need to survive a rollback.
