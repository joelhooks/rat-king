# T3 mailbox relay

The release desk installs one user unit on the same host, under the same account as T3. Nothing in the repository installs or enables it. Set `RATKING_T3_RELAY_NODE` to the absolute Node executable and `RATKING_T3_RELAY_ENTRY` to `apps/ratking-cli/bin/ratking-t3-relay.ts` in the release checkout. Put both in `~/.config/rat-king/t3-relay.env`. Set `RATKING_CONFIG` if the Rat King config is not in its normal location; `RATKING_T3_RELAY_CONFIG` overrides the relay config. The T3 defaults are `~/.t3` and `~/.local/bin/t3`; `T3CODE_HOME` and `RATKING_T3_BINARY` override them.

The service must reach the account's secret store from the user manager, not just from an interactive shell. Use an absolute `secretsCommand` in `RATKING_CONFIG` or give the service its own `PATH`. Run `whoami` in the T3 thread to enroll and mint its signing key on first use. The relay never mints. Its dry run checks that existing thread keys can be leased without printing any key, sending mail, or acquiring a reader lease.

Copy `t3-relay.example.json` into `~/.config/rat-king/t3-relay.json`. Leave `threadAllowlist` unset for normal operation. The relay follows all eligible seats. If you set a non-empty `threadAllowlist` during a rollout, only those seats can wake; other seats retain their mail. Verified senders with a fleet directory name are eligible by default, even without a per-thread policy. Use `threads.<name>.block` to keep particular verified senders unread and out of T3. The old `senders` key is ignored with one warning per process. The relay has no separate outsider allowlist. Set `noticeDesk` to the fleet desk in the private relay JSON; it is not the desk from the thread's enrollment. Set `threads.<name>.noticeDesk` to send that thread's alarms and held-mail notices to another desk, such as `switchboard` for a thread whose project desk doesn't drive it. Set `wake` to `off` to keep mail held without starting turns. `ratking inbox` reads alongside the relay lease without taking it. Reloads occur on each pass. Stop the unit only if needed for recovery; a sender checking presence will normally refuse mail to a thread without a live T3 relay or a Pi reader running inside that thread. A CLI inbox hold does not count. A live lease from an older mailbox that omits `renders` is accepted with a warning. T3 copies with no live relay are skipped with a warning; the primary send continues.

In one 32-minute rollout run, the relay service peaked at about 590 MB of memory.

The unit's `StateDirectory=ratking-t3-relay` supplies `STATE_DIRECTORY` (normally `~/.local/state/ratking-t3-relay`) and makes the directory private (`0700`). `UMask=0077` protects new files including `wake.sqlite` (`0600`). For a manual run, export the same `STATE_DIRECTORY`, create it with `install -d -m 0700`, and set `umask 077` before running Node. Run `"$RATKING_T3_RELAY_NODE" "$RATKING_T3_RELAY_ENTRY" --once --dry-run` as the service account with the intended config and overrides. After the service starts, check `stat -c '%a %n' "$STATE_DIRECTORY" "$STATE_DIRECTORY/wake.sqlite"`. Preserve the journal across restarts and rollbacks. Verify `PRAGMA journal_mode` returns `wal`. Use SQLite's online backup API, a consistent snapshot that includes `wake.sqlite-wal` and `wake.sqlite-shm`, or stop writers and checkpoint before copying. Never copy a live `wake.sqlite` alone.

Ordinary mail waits for an idle thread and a quiet window (default 15 minutes, `quietMinutes`). Two things end that wait early:

- **Ride along.** Any priority turn also carries the thread's held ordinary mail, oldest first, within the batch caps. This holds even when T3 is waiting on background work, because the turn was starting anyway.
- **Maximum hold.** After `maxHoldMinutes` (default 30), ordinary mail goes as soon as the thread is idle, without the quiet window. Delegated tasks, monitors (awaited or not) and unawaited commands no longer hold it. A running turn, a pending request, an awaited command, a monitor that needs a person or an unknown wait still does. A reply to this thread's own ask has the same limit behind an awaited monitor. Behind pull request watches alone, which T3 runs itself, it goes at once, as it does behind delegated tasks. The hold's reason names what is open. While mail waits inside this limit, the deadline notice waits too, until 2 minutes past it. These turns stop once the seat has used half its hourly cap, so priority mail keeps the rest.

Ordinary mail alone never starts a turn on a thread stopped in T3. The relay checks for a Stop again just before sending. A Stop that T3 marked cancelled on retry doesn't count. The mail waits until a newer run starts there, or rides a priority turn.

Verified operator mail and direct mail from a sender in `threads.<name>.urgentSenders` skip that window. All mail waits for the active turn to settle. Urgent mail skips only the quiet window. Background work alone does not block these senders. The relay still applies verification, block and attention rules. The list uses exact names. For example:

```json
{
  "threads": {
    "example/t3-aaaaaaaa": { "urgentSenders": ["example/alerts"] }
  }
}
```

Verified direct replies whose parent or conversation root was sent by this thread also skip the quiet window after the turn settles. The relay accepts at most one urgent batch per seat per minute, even across restarts. Extra mail waits together for the next eligible batch. The hourly cap, backoff and unresolved-attempt checks still apply. If urgent mail waits two minutes, or ordinary mail waits the quiet period plus two minutes, the relay logs a warning and notifies the seat's alarm desk once for the oldest overdue message, with the number held and the oldest age. If ordinary mail is still held 15 minutes past the maximum hold, the relay sends one stranded-mail notice to the global `noticeDesk`, with the count, oldest age and cause. A thread's `noticeDesk` override doesn't move this notice. It is not repeated, even after a restart, until that mail is delivered and new mail strands. It also covers seats with `wake` set to `off`, but not seats outside `threadAllowlist`. The relay logs the seat and reason when a hold changes. A fallback warning means the relay needs a second read, not that T3 is busy. The live relay gives `thread show` 15 seconds per attempt.

The relay checks for pending requests again immediately before sending. T3's `thread send` can treat mail as an answer if a question appears between that check and acceptance. The checks are not atomic. If T3 reports `answered`, the relay alerts the desk, leaves the attempt unresolved and neither acknowledges nor retries the mail. Review the question and its answer before reconciling.

Reply priority uses IDs from sends admitted by the updated clients on the relay host; it does not backfill earlier messages. Clients and relay must share the Rat King state directory. A never-run thread uses its creation time; a terminal run without a completion time uses the thread update time. The relay immediately rechecks status and the projection before calling only `t3 thread send --json`, without `--wait`. The check cannot see browser drafts and is not atomic with T3 acceptance. The receipt records the checked time, status, active run, pending request count, quiet threshold, quiet time, prior run or initial settle, mail ids, and accepted run id. It names the tested T3 projection schema (migration 120). A replay only re-acks ids already journaled. Batches cap at 32 messages, 128 KiB of quoted content and 110,000 characters of text, because T3 refuses more than 120,000. Priority mail goes in first. A single message over the text limit goes alone, cut short with the `ratking read` command that shows it in full. Further mail waits for the next settle.

The hourly cap defaults to six attempts. An exit 2 counts against the cap and delays the next attempt exponentially from 15 seconds up to 15 minutes. Three consecutive exit-2 results or three consecutive failing passes raise a desk alarm. T3's `cli/thread.ts` assigns exit 2 to `ThreadNeedsInputError` during `finishRun`, which `threadSendCommand` enters only with `--wait`. Exit 2 is unexpected in this relay's mode. A visible pending request blocks delivery. Invalid signatures are quarantined and acknowledged only after the alarm is sent. Relay alarms go to `threads.<name>.noticeDesk`, then the enrollment desk, then the global `noticeDesk`. A changed override applies on the next pass. Alarm dedupe keys don't include the desk, so an alarm already sent this hour or day isn't repeated to the new desk. If neither exists, the relay logs locally but leaves the alarm unrecorded and the quarantined mail unread. Unsigned mail or mail without a verified fleet name stays unread and cannot start a turn. The next eligible batch includes one line with the held count, not the held content. The relay sends a separate notice to the thread's `noticeDesk` override, or else the global `noticeDesk`, at most once per desk per thread per day. The notice follows the override because the override routes everything about that thread; it still never goes to the enrollment desk, which may not be the desk triaging unsigned mail. Without the global `noticeDesk`, it warns once per process; a thread with neither sends no held-mail desk notice. The user journal logs at Info.

A missing or unreadable projection is a failed pass, not proof of retirement. The relay retires a seat only after three consecutive passes with an archived or deleted row and a successful desk alarm. A later send from that exact thread can restore the same seat and key when its local T3 projection shows it live again. Older retirement records and explicit operator retirements are not automatically restored.

## Turn-free probe

Leave this off unless the host already has an enrolled, archived canary thread with its original signing identity. Set both keys in the relay config and restart **only the relay** to enable it:

```json
{
  "probeSeat": {
    "name": "example/t3-aaaaaaaa",
    "thread": "aaaaaaaa-example-thread"
  },
  "probeSocket": "/private/owned/dir/probe.sock"
}
```

Use an absolute socket path no longer than 103 bytes in a directory owned by the relay user with mode `0700`. The runner runs as the same user. An existing socket path is never unlinked to take over the listener. If a crash leaves a stale socket, confirm the relay is stopped before removing that exact socket. Keep the archived row and the local enrollment record (a relay-retired record under `retired/relay/` also works). A deleted, missing or unarchived row fails. Do not create or reopen a T3 thread for the probe. The configured seat is excluded from normal delivery for the full process lifetime. Remove both keys and restart the relay to disable it; don't unarchive the seat.

```sh
ratking-t3-relay probe --socket /private/owned/dir/probe.sock example/t3-aaaaaaaa aaaaaaaa-example-thread
```

The CLI prints one JSON line (`version: 1`, `ok`, `name`, `thread`, `stages`) and exits nonzero on failure. Evaluate `lease`, then `projection`, then `admission`. A failed stage includes `reason`; dependent stages are `skipped`. A pass reports the live `generation` and `expiresAt`, `archived: true`, and `verified: true` / `postable: true` respectively. The CLI times out after 15 seconds; allow 20 seconds in the runner.

The relay owns a real, lease-only reader for the archived seat. It seals a marked, addressed Rat King message and opens it in memory using the real signature and sender checks. The probe checks live relay policy and the wake journal without recording an attempt. It reads the T3 projection directly in SQLite read-only mode, then runs the shared idle and quiet-time check against persisted run and request state, treating archive status as a probe-only exception. This does not check T3's live `thread show` view, the production mailbox send/intake path, or provider acceptance. It never starts T3, publishes or acknowledges mail, or puts the specimen in a T3 thread, mailbox or local conversation journal.

## Recovery

If a send fails with an unknown outcome, the relay holds the batch without retrying. A nonzero exit other than exit 2 records the exit code and fixed diagnostic categories from the last three lines of a 4 KiB stderr tail, never raw output. The relay looks for the batch marker on a user message linked to one run in that thread. A match records acceptance and allows acknowledgement without another send. A newer run alone proves nothing: the relay logs the change once and keeps looking for the marker without hourly alarms. An `answered` receipt always requires manual review.

For manual recovery, stop the relay so you aren't reconciling an in-flight dispatch. Run `"$RATKING_T3_RELAY_NODE" "$RATKING_T3_RELAY_ENTRY" reconcile <thread-id-or-rat-king-name>` with the same environment. It looks for the relay's unique marker on a T3 user message linked to a run, records that run if found, and leaves acknowledgement to replay on restart. An absent projection row is not proof of non-acceptance: a queued turn may not yet be visible. Use `--not-accepted` only after independently confirming T3 did not accept the turn. Then restart the relay; mail is still held for a fresh check. Never clear a journal row just because a command timed out.
