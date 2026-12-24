# T3 mailbox relay

The release desk installs one user unit on the same host, under the same account as T3. Nothing in the repository installs or enables it. Set `RATKING_T3_RELAY_NODE` to the absolute Node executable and `RATKING_T3_RELAY_ENTRY` to `apps/ratking-cli/bin/ratking-t3-relay.ts` in the release checkout. Put both in `~/.config/rat-king/t3-relay.env`. Set `RATKING_CONFIG` if the Rat King config is not in its normal location; `RATKING_T3_RELAY_CONFIG` overrides the relay config. The T3 defaults are `~/.t3` and `~/.local/bin/t3`; `T3CODE_HOME` and `RATKING_T3_BINARY` override them.

The service must reach the account's secret store from the user manager, not just from an interactive shell. Use an absolute `secretsCommand` in `RATKING_CONFIG` or give the service its own `PATH`. Run `whoami` in the T3 thread to enroll and mint its signing key on first use. The relay never mints. Its dry run checks that existing thread keys can be leased without printing any key, sending mail, or acquiring a reader lease.

Copy `t3-relay.example.json` into `~/.config/rat-king/t3-relay.json`. Leave `threadAllowlist` unset for normal operation. The relay follows all eligible seats. If you set a non-empty `threadAllowlist` during a rollout, only those seats can wake; other seats retain their mail. Verified senders with a fleet directory name are eligible by default, even without a per-thread policy. Use `threads.<name>.block` to keep particular verified senders unread and out of T3. The old `senders` key is ignored with one warning per process. The relay has no separate outsider allowlist. Set `noticeDesk` to the fleet desk in the private relay JSON; it is not the desk from the thread's enrollment. Set `threads.<name>.noticeDesk` to send that thread's alarms and held-mail notices to another desk, such as `switchboard` for a thread whose project desk doesn't drive it. Set `wake` to `off` to keep mail held without starting turns. `ratking inbox` reads alongside the relay lease without taking it. Reloads occur on each pass. Stop the unit only if needed for recovery; a sender checking presence will normally refuse mail to a thread without a live T3 relay or a Pi reader running inside that thread. A CLI inbox hold does not count. A live lease from an older mailbox that omits `renders` is accepted with a warning. T3 copies with no live relay are skipped with a warning; the primary send continues.

In one 32-minute rollout run, the relay service peaked at about 590 MB of memory.

The unit's `StateDirectory=ratking-t3-relay` supplies `STATE_DIRECTORY` (normally `~/.local/state/ratking-t3-relay`) and makes the directory private (`0700`). `UMask=0077` protects new files including `wake.sqlite` (`0600`). For a manual run, export the same `STATE_DIRECTORY`, create it with `install -d -m 0700`, and set `umask 077` before running Node. Run `"$RATKING_T3_RELAY_NODE" "$RATKING_T3_RELAY_ENTRY" --once --dry-run` as the service account with the intended config and overrides. After the service starts, check `stat -c '%a %n' "$STATE_DIRECTORY" "$STATE_DIRECTORY/wake.sqlite"`. Preserve the journal across restarts and rollbacks. Verify `PRAGMA journal_mode` returns `wal`. Use SQLite's online backup API, a consistent snapshot that includes `wake.sqlite-wal` and `wake.sqlite-shm`, or stop writers and checkpoint before copying. Never copy a live `wake.sqlite` alone.

Ordinary mail waits for an idle thread and a quiet window (default 15 minutes, `quietMinutes`). T3 cannot tell the relay that someone is typing, so the quiet window is the only protection for a half-written message. Three things end the wait early:

- **Ride along.** Any priority turn also carries the thread's held ordinary mail, oldest first, within the batch caps. This holds even when T3 is waiting on background work, because the turn was starting anyway.
- **Saved for the next turn.** After `maxHoldMinutes` (default 30), or two minutes for urgent mail, mail that still can't start a turn is saved in the thread instead. See [Saved mail](#saved-mail).
- **Maximum hold, on a T3 that can't save.** After `maxHoldMinutes`, ordinary mail goes as soon as the thread is idle, without the quiet window. A T3 that can save keeps the quiet window and saves the mail instead. On both, delegated tasks, monitors and commands (awaited or not) no longer hold it. A running turn, a pending request, a monitor or command that needs a person, provider background work or an unknown wait still does. A reply to this thread's own ask waits two minutes behind an awaited monitor or command, because either may be waiting for that reply. Behind pull request watches alone, which T3 runs itself, it goes at once, as it does behind delegated tasks. The hold's reason names what is open. While mail waits inside this limit, the deadline notice waits too, until 2 minutes past it. Turns for ordinary mail past this limit stop once the seat has used half its hourly cap.

### Awaited commands

A command may be waiting for something only this thread can do, so mail doesn't wait for the command to end. A direct message or ask starts a turn five minutes after the relay first sees it, and a reply to the thread's own ask after two. A copied ask starts that five minutes only if a filter rule wakes for it, the operator sent it or routing chose this thread for it. Other copies don't. Mail that is waiting by then goes in the same turn. These turns can use the whole hourly cap.

The quiet window applies here only if a person used the thread within `quietMinutes`: a turn holding a person's message is running or ended in that time, or someone answered, approved or dismissed a T3 request in it. If the relay can't read that, it keeps the window. Without it, a person who starts typing a reply to a turn an agent started isn't protected: mail can start a turn first, and their message then queues or steers.

A new turn normally leaves an awaited command running, and T3 still wakes the thread when the command ends. The exception is a provider whose model list changed since its session opened: T3 reopens that session on the next turn, which ends its commands without telling the agent. Claude refuses a turn that would need a new process while a command runs; T3 passes the refused message on with the next turn. In the Cursor and OpenCode adapters, only a Stop, a rewind or closing the session ends a command.

### Saved mail

A thread that is always busy never goes quiet, so mail that waited for quiet could wait for hours. The relay saves that mail with `t3 thread send --wake next`. T3 stores the message in the thread and includes it with the next ordinary turn, such as the person's own next message. Saving never starts or steers a turn, never answers an open question and never goes ahead of a message someone has queued.

- **When.** Mail is saved once it is past the limit above and the relay can't start a turn. That includes a long running turn, the quiet window and provider background work. An open question, a Stop, a held T3 message queue, or an archived or deleted thread still holds it.
- **Acknowledged when stored.** The journal row is keyed `next:<first mail id>`. Saves don't count toward the hourly cap or the one-urgent-batch-a-minute limit, because they start nothing.
- **Journaled last.** The relay writes the journal row after every check has passed, right before the save. A check that fails or times out leaves nothing to reconcile.
- **Proof of reading.** Each pass checks which run took the saved message, from `contextMessageIds` on a run attempt whose provider turn really started.
- **One turn if nothing reads it.** Unread saved mail starts one turn: after the full quiet window for ordinary mail, or at the next idle point for urgent mail. Behind an [awaited command](#awaited-commands), ordinary saved mail that isn't a copy also starts it as soon as the turn ends, unless a person used the thread. If that turn reads some of the saved mail but not all, the rest gets another turn under the same rules. If it reads none, the relay starts no more.
- **Support is checked, not assumed.** The relay reads `t3 thread send --help` when a save is due, remembers the answer for 10 minutes and checks again right before saving. If help loads and `--wake` doesn't offer `next`, nothing is saved and the maximum hold applies. If help fails, the relay can't tell: it holds the mail, keeps the quiet window and checks again on the next pass.
- **Size.** T3 gives a turn at most 16,000 characters of saved mail, oldest first, so a saved batch stops at 15,000 JSON-encoded characters. A turn started for saved mail stays under 100,000 characters, because a longer message would leave T3 less room for the saved mail. One longer message is cut, with the `ratking read` command that shows it in full.
- **T3 restarts.** Saved mail is a row in T3's database with no run attached. A restart neither loses nor starts it. If T3 is down when a save is due, the mail stays held and the relay retries with backoff.

A Stop in T3 holds all mail, urgent mail and the turn for saved mail included, until a newer run starts there. The one exception is direct mail from a sender in `personSenders`, which goes alone; other held mail waits for the run it starts. The relay checks for a Stop again just before sending. A Stop that T3 marked cancelled on retry doesn't count. A held T3 message queue holds all mail, `personSenders` included, until T3 or a person releases it.

Two lists let a sender's verified, direct mail skip the quiet window. Copies and quiet mail never count.

- `personSenders`, for the whole relay, is for a person's own signing names, such as their phone. Their mail also goes through a Stop. It is empty by default, and with it empty a Stop holds everything. List the exact main name from the directory, such as `joel-iphone`, never its alias `joel-phone`. The relay sees only main names, so an alias matches nothing and gives no warning. Leave the list empty until Joel confirms who signs as what.
- `threads.<name>.urgentSenders`, for one thread, skips only the quiet window, never a Stop. Anything listed here can start a turn while someone is typing.

All mail waits for the active turn to settle. Background work alone does not block these senders. The relay still applies verification, block and attention rules. Both lists use exact names, and no name is special: `operator` signs fleet alarms, so its mail waits like any other. For example:

```json
{
  "personSenders": ["example-phone"],
  "threads": {
    "example/t3-aaaaaaaa": { "urgentSenders": ["example/alerts"] }
  }
}
```

Verified direct replies whose parent or conversation root was sent by this thread also skip the quiet window after the turn settles. The relay accepts at most one urgent batch per seat per minute, even across restarts. Extra mail waits together for the next eligible batch. Urgent batches skip the hourly cap and don't count toward it. If one thread gets more than 20 urgent turns in an hour, its alarm desk gets a quiet notice with the count and the main senders, at most once an hour. Nothing is held. Backoff and unresolved-attempt checks still apply.

There are two notices for waiting mail:

- **Deadline notice, quiet.** It goes to the seat's alarm desk without waking it when mail is still held past its deadline after a delivery attempt. The deadline is two minutes for urgent mail. For ordinary mail it is two minutes past the maximum hold behind a running turn or the quiet window, and two minutes past the quiet period behind anything else. A wait that ends at the maximum hold, such as a monitor, moves both to two minutes past it. Notices for a thread are at least an hour apart, with the count, oldest age and cause, and each message is reported at most once.
- **Stranded notice, loud.** It wakes the global `noticeDesk` when delivery has really failed. It covers ordinary mail held 15 minutes past the maximum hold and urgent mail held 15 minutes. It also covers saved mail still unread 15 minutes after a turn was started for it, 15 minutes past the maximum hold behind anything except a running turn or the quiet window, or two hours behind those. Copies and quiet mail that ride along in a saved batch don't count. The notice says what holds the mail and what to do about it, how many of the thread's waiting messages are urgent, and who sent the oldest urgent one. During a turn or the quiet window, and for 15 minutes after, saved mail that the thread's own commands printed isn't stranded unless a turn was started for it: before sending the notice, the relay looks in T3's record of the thread's finished commands for `ratking` JSON output with the message's full body. That is a guess, because T3 records everything a command printed and the agent may have seen only part of it. So the mail still comes with the next turn, and if that turn leaves it unread, or none can start, the notice goes out. The relay looks at most every five minutes for a thread, because the first look at a long turn can take seconds and holds up every thread. The notice can be that much later.

Ordinary, urgent and saved mail each have their own stranded episode. A thread's `noticeDesk` override doesn't move the stranded notice. It is not repeated, even after a restart, until that mail is delivered or read and new mail strands. It also covers seats with `wake` set to `off`, but not seats outside `threadAllowlist`. The relay logs the seat and reason when a hold changes. A fallback warning means the relay needs a second read, not that T3 is busy. The live relay gives `thread show` 15 seconds per attempt.

The relay checks for pending requests again immediately before sending. T3's `thread send` can treat mail as an answer if a question appears between that check and acceptance. The checks are not atomic. If T3 reports `answered`, the relay alerts the desk, leaves the attempt unresolved and neither acknowledges nor retries the mail. Review the question and its answer before reconciling.

Reply priority uses IDs from sends admitted by the updated clients on the relay host; it does not backfill earlier messages. Clients and relay must share the Rat King state directory. A never-run thread uses its creation time; a terminal run without a completion time uses the thread update time. The relay immediately rechecks status and the projection before calling only `t3 thread send --json`, without `--wait`. The check cannot see browser drafts and is not atomic with T3 acceptance. The receipt records the checked time, status, active run, pending request count, quiet threshold, quiet time, prior run or initial settle, mail ids, and accepted run id. It names the tested T3 projection schema (migration 120). A replay only re-acks ids already journaled. Batches cap at 32 messages, 128 KiB of quoted content and 110,000 characters of text, because T3 refuses more than 120,000. Priority mail goes in first. A single message over the text limit goes alone, cut short with the `ratking read` command that shows it in full. Further mail waits for the next settle.

A quoted message carries the sender's own label, such as a desk's callsign, as `senderLabel` beside the `sender` name. The label is the sender's claim, not proof of who they are, so check `sender` when it matters. The relay removes control characters, hidden characters and markup, and cuts it at 64 characters. It drops the label when the mail is unsigned, or when the label:

- has "Joel" or "operator" as a whole word, including accented and full-width spellings;
- has two words joined by a slash that aren't the sender's own address, which also drops honest labels such as "CI/CD desk" or "pause / resume";
- mixes Latin letters with Armenian, Cherokee, Coptic, Cyrillic, Greek or Lisu ones.

These checks don't catch everything. A label can still copy another agent's label or a name without a slash, such as `switchboard`. It can also hold:

- a longer word such as "JoelHooks", a spaced-out name or small capitals;
- look-alikes within one alphabet, such as "JoeI" with a capital i, "J0el", "Jıoel" or an all-Greek "ΙΟΕΛ";
- an address with a doubled or unusual slash, such as `//`, `⧵` or `⟋`.

T3 starts a new card at any quoted line that begins with `{` and reads as a mail header. The relay therefore puts one extra space before every body line that begins with `{`, so a message can't add a card in someone else's name. The tests check this with a pinned copy of T3's parser, `packages/ratking-client/test/fixtures/t3-20261222.8-relay-mail.ts.txt`. They can't see T3 change, so compare that file with `packages/client-runtime/src/relayMail.ts` at each T3 release and update it when they differ.

The journal keeps the label in `t3_mail.sender_label`, a nullable column added at startup. Mail delivered before the upgrade has no stored label and gets none; mail still held gets its label when the relay reads it again. Release 37 and older ignore the column.

T3 doesn't show saved mail to a turn that is already running, so a long turn can leave urgent mail unseen for hours. `urgentHintMinutes` lets the relay tell that turn. It is off unless set, either for the whole relay or for one thread as `threads.<name>.urgentHintMinutes`, which overrides the whole-relay value. `0` turns it off. Any other value that isn't a whole number above zero also turns it off there, with a warning, and never stops mail. When urgent mail has waited that many minutes during a running Claude or Codex turn, the relay writes a small file to `hints` in its state directory, named after the agent's session ID:

```text
<expires> <count> <oldest arrived> <mailbox position before the oldest> <oldest sender>
```

Times are Unix seconds. The file has no message text, and the sender's name is cut to 64 characters. A hook on the agent's side takes the file after a tool call and adds one line of context, with a `ratking inbox --all --after <position> --json` command that prints the mail. Once it has added the line, it leaves an empty `.<session>.shown` file beside it, and only then does the relay count the hint as shown. Each message is counted in one shown hint only. Hints for a thread are at least 10 minutes apart, including when one was taken but never shown, such as an expired file. The relay logs both cases, with the mail IDs. Don't set `urgentHintMinutes` with a hook that doesn't leave the marker, because the same mail would then be mentioned every 10 minutes. It gives no hint for mail a turn was already started for, or for a thread with `wake` set to `off`. A command having printed the mail doesn't stop the hint, because the agent may not have seen that output. It removes the file when the turn ends, and clears the folder at startup. A file expires after five minutes unless the relay renews it. A hint doesn't settle mail, so the next turn still gets it. If hints fail, the relay logs a warning and delivers mail as usual.

The hourly cap defaults to six attempts for ordinary mail. `wakesPerHour` sets it for the whole relay, and `threads.<name>.wakesPerHour` overrides it for one thread, where `<name>` is the thread's full Rat King name, such as `example/t3-aaaaaaaa`. If a thread's value isn't a whole number above zero, the relay logs a warning and uses the global cap for that thread. A bad value in most other fields makes the relay refuse the whole file and hold all mail until it is fixed. The relay also logs a warning for each `threads` key that matches no thread it serves. When the cap holds ordinary mail, the desk gets one alarm an hour. An exit 2 counts against the cap, even for urgent mail, and delays the next attempt exponentially from 15 seconds up to 15 minutes. Three consecutive exit-2 results or three consecutive failing passes raise a desk alarm. T3's `cli/thread.ts` assigns exit 2 to `ThreadNeedsInputError` during `finishRun`, which `threadSendCommand` enters only with `--wait`. Exit 2 is unexpected in this relay's mode. A visible pending request blocks delivery. Invalid signatures are quarantined and acknowledged only after the alarm is sent. Relay alarms go to `threads.<name>.noticeDesk`, then the enrollment desk, then the global `noticeDesk`. A changed override applies on the next pass. Alarm dedupe keys don't include the desk, so an alarm already sent this hour or day isn't repeated to the new desk. If neither exists, the relay logs locally but leaves the alarm unrecorded and the quarantined mail unread. Unsigned mail or mail without a verified fleet name stays unread and cannot start a turn. The next eligible batch includes one line with the held count, not the held content. The relay sends a separate notice to the thread's `noticeDesk` override, or else the global `noticeDesk`, at most once per desk per thread per day. The notice follows the override because the override routes everything about that thread; it still never goes to the enrollment desk, which may not be the desk triaging unsigned mail. Without the global `noticeDesk`, it warns once per process; a thread with neither sends no held-mail desk notice. The user journal logs at Info.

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

If a send fails with an unknown outcome, the relay holds the batch without retrying. A nonzero exit other than exit 2 records the exit code and fixed diagnostic categories from the last three lines of a 4 KiB stderr tail, never raw output. The relay looks for the batch marker on a user message linked to one run in that thread. A match records acceptance and allows acknowledgement without another send. For a save, it looks for the marker on a saved message, which has no run. A newer run alone proves nothing: the relay logs the change once and keeps looking for the marker without hourly alarms. An `answered` receipt always requires manual review.

Stopping the relay lets a send that has begun finish, for up to 10 seconds, and records its result. No new one begins. This needs `KillMode=mixed` in the unit, because systemd otherwise signals the running `t3` command too. If the wait runs out, or the relay is killed outright, the attempt stays uncertain and the alarm says the relay stopped during it. A `t3` command that never started counts as not sent, and the relay tries again. That includes a wrapper script whose T3 program is missing or can't be run, as long as the shell's own one-line error is all it printed.

For manual recovery, stop the relay so you aren't reconciling an in-flight dispatch. Run `"$RATKING_T3_RELAY_NODE" "$RATKING_T3_RELAY_ENTRY" reconcile <thread-id-or-rat-king-name>` with the same environment. It looks for the relay's unique marker on a T3 user message linked to a run, or on a saved message, records what it finds, and leaves acknowledgement to replay on restart. An absent projection row is not proof of non-acceptance: a queued turn may not yet be visible. Use `--not-accepted` only after independently confirming T3 did not accept the turn. Then restart the relay; mail is still held for a fresh check. Never clear a journal row just because a command timed out.
