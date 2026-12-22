# Mailbox restore drill

`restore-drill` is an opt-in, local Linux nest action. It never calls the production restore, deploy or listener lifecycle. Run it on the mailbox host, from the source checkout, with Node 24+, Python 3.12+ and systemd. Set `isolationScope` to `user` on a host with user namespaces for the qualified user-manager path. Manual runs default to a system transient service through `sudo -n`.

## Configuration

Add `restoreDrill` beside `runtime` in the private fleet stage file. Example values are invented:

```json
{
  "restoreDrill": {
    "bucket": "example-mailbox-cells",
    "celld": "/opt/example/bin/celld",
    "knownDid": "did:web:desk.example.invalid",
    "knownName": "example/desk",
    "messageDid": "did:web:reader.example.invalid",
    "node": "/usr/local/bin/node",
    "receipts": "/srv/example-state/restore-drill.jsonl",
    "scratchParent": "/srv/example-scratch",
    "weed": "/opt/example/bin/weed"
  }
}
```

`knownName` must be an ordinary name the issuer lists in both the live service and the backup, with `knownDid` taken from the live issuer. A host's reserved names, such as the switchboard, live only in that host's local table and never in the issuer, so they can't serve as proof names. A name missing from the restored issuer fails with `PROOF_NAME_NOT_IN_ISSUER`.

The scratch parent and receipt parent must already exist. The scratch parent cannot overlap the backup share or any production data root declared in `runtime.RATS_NEST_INSTANCE`. The receipt cannot live inside those protected roots. Keep instance configuration, receipts and actual host paths outside the public repository.

Run:

```sh
RAT_KING_STAGE_CONFIG=/srv/example-state/fleet.json node stacks/nest/cli.ts restore-drill
```

The action requires fleet stage and explicit drill settings. Missing settings leave it unavailable. It uses the existing `runtime.RAT_KING_BACKUP_ROOT` and reads that share only. It refuses a running backup or the 10:00–10:14Z backup window.

For an older recovery point, append `--archive <published-directory-name>`. Supply the full timestamp and identifier, not a path. A named run takes the same lock but writes to the configured receipt path plus `.named`, so an older archive cannot clear or trip the weekly alarm. This selects a nightly publication, not the [continuous object copy](STORAGE-DURABILITY.md).

## Proofs

1. Select the exact named directory or, by default, the newest dated directory with a published manifest. Never fall back to a different publication. The weekly timer always selects newest. For tar archives, this drill accepts format 4 only. It also accepts format 5 tree snapshots.
2. Check free disk space against archive bytes plus extracted bytes, with 20% headroom and another GiB. Copy while checking SHA-256 and byte length. Stream-extract only regular files/directories under `celld` and `seaweedfs`; refuse links, traversal, duplicates and inventory overruns. Compare both archive and actual extracted inventories exactly with the manifest.
3. Start fresh child processes in a unique `restore-drill-<random>.service`, with `PrivateNetwork=yes`, `PrivateTmp=yes`, a runtime deadline and control-group teardown. Allocate ten ephemeral ports inside the isolated loopback namespace. Generate scratch S3 credentials. Derive `-volume.max` from the live SeaweedFS unit's effective argv, read-only; refuse an unreadable, missing, automatic or ambiguous value. Before starting services, count unique restored `.dat`/`.idx` volume slots and require that count plus 16 to fit under the live maximum. Refuse with `restore needs N volume slots, max M` otherwise. Keep the 64-MB master size limit and loopback binding. Wait for both filer and S3 readiness before starting celld. Never load production environment files or signing keys.
4. Read the restored application's version and health. Inspect cached SQLite schemas and celld's `_cf_METADATA.actor_name` read-only before any mailbox activation; do not require application metadata that a cold actor has not reconstructed yet. Close every SQLite handle explicitly rather than relying on its transaction context manager or garbage collection. Select exactly two distinct configured DIDs: `messageDid` (the message actor) and `knownDid` (the desk actor). Activate only those scopes, one at a time, inspect their current SQLite epochs read-only, and evict each afterward. Derive the newest message in the configured message actor and the two selected actors' message/event counts. Missing or ambiguous selected identities fail closed; unrelated cached scopes never activate. Validate the selected actors' application schemas and recipient identities after activation.
5. Temporarily add an in-memory ephemeral signer's public key to the copied deployment's public authorization bindings. Keep the restored application code unchanged. Read the selected actor's newest message envelope through `mailbox.list`; paginate only the two selected mailboxes and compare event/message totals with zero tolerance. Filter the restored issuer directory by the configured name, paginate matching rows, and require an exact name and the configured DID. A substring or template-derived DID is not proof. Activate its mailbox through `resolveLease`, then prove its saved lease record read-only. An expired lease is valid backup evidence; the drill never renews it. Restore the copied authorization bindings in `finally`. Evict both selected scopes after the API phase and retain deactivation outcomes in the private receipt.
6. Before stopping owned children, capture at most the last 200 lines or 64 KiB of each stdout/stderr stream, whichever is smaller. Keep fixed diagnostic classes, suppressing free-form output. Weed classes include no-free/writable-volume, assignment, growth, read-only and disk events. Timeout lines alone may also retain endpoint authorities (no URL userinfo, path or query), bucket names, allowlisted operation names and error kinds. These explicitly permitted endpoint/bucket fields are private diagnostic metadata, not public publication output. Lines containing body or credential-value fields suppress target extraction. Check fixed classes with the publication fence. Record exact argv and environment variable names, never values. Copy these diagnostics into the mode-0600 receipt before deleting scratch; even failed startup diagnostics survive root removal. A diagnostic-retention failure never replaces an already propagating proof failure; the parent can recover tails after the worker releases its resources. If retention is the only failure, it remains fatal. The proof driver's promise finalizer likewise preserves its first failure if restoring the auth fixture also fails. It records an allowlisted `step` before work and advances `lastOk` only after success. Failure records snapshot both before cleanup changes the progress state. They preserve Effect Fail, Die and Interrupt causes through `runPromiseExit`, fixed assertion codes, allowlisted `_tag` values, HTTP status and known XRPC error codes, including Rejected outcomes. They never classify by message text or retain arbitrary reasons. Final eviction records retain a fixed outcome code and HTTP status when available, alongside the existing required boolean. The parent copies the final progress and failure records before root deletion; logging safe metadata precedes file writes so file-write failure cannot suppress the journal attempt. No requests, tokens, bodies or free-form errors are dumped. Stop owned children, prove the unique unit and cgroup have gone, then delete only the root whose marker, device and inode match this run. A cleanup failure keeps the run failed and retains the root for inspection. Append and fsync one private JSONL receipt. A missing proof or teardown field cannot pass the typed receipt contract.

Format 4 does **not** contain logical mailbox row counts. The manifest proof is the exact filesystem inventory. Logical counts use the restored SQLite data as their baseline and the scratch HTTP API as their readback. These are separate claims, not invented manifest fields.

### Exact count definition

`mailbox.list` is a sequence-bounded event replay, not a list of currently unread messages. It authorizes one recipient and returns every event with `afterSeq < seq <= throughSeq`, in ascending sequence order. The drill starts at sequence zero and follows the snapshot cursor through every page. There is no expiry, acknowledgment/consumption, tombstone, retired-name or age/retention-window filter in this query. Retirement and delivery state do not remove historical admissions from this replay.

The transient worker keeps its 6 GiB hard limit. Its 4.5 GiB `MemoryHigh` asks the kernel to reclaim cache before celld begins shedding at 95% of that limit. Unlike separate production units, the drill charges SeaweedFS, celld and their file cache to one cgroup. A 503 during name lookup can mean load shedding even with writable volumes and no OOM kills. Check the child diagnostics for `absolute memory cap reached` and the worker’s `memory.stat` for file versus anonymous charges. The receipt’s volume headroom is the required reserve, not the number of free slots.

The inventory counts **all rows in `events`** and **all rows in `messages`**, not just delivered/unacked state. It also reads each stored message's exact `(recipient, sender, messageId)` key: the verified SQLite recipient plus the stored `sender` and `tid` columns. Those keys stay in the private scratch inventory and process memory, never in failure metadata or the final key-proof summary.

The API side counts every returned event. For recognized `MessageEvent` values, it builds a **distinct set of `(receipt.recipientDid, receipt.message.senderDid, receipt.message.messageId)` keys**. Repeated admissions remain separate events but add no new message key. Later receipt/attention events do not add message keys. Delegated copies use their receipt's copy identity, not the envelope's original message identity, including for the newest-message readback.

The proof requires **both set differences to be zero**: every event key must have a stored row, and every stored row must have an event key. Equal totals alone are not proof. A missing stored row fails first with `EVENT_KEYS_WITHOUT_STATE`; a stored row without a replayed admission fails with `STATE_KEYS_WITHOUT_EVENT`. Both retain only the numeric difference and inventory position. After key equality, total replayed events must equal the SQLite event inventory and distinct message keys must equal stored message rows, with **zero tolerance**. Invalid sequences, missing admissions, wrong recipients and same-cardinality substitutions remain failures. Numeric `mailboxKeyProofs` report both zero differences and admission/repeat counts separately; keys and message contents are not included.

Current admissions append an event and insert a message row transactionally, and current duplicate-send paths return an existing admission. Historical repeated admissions cannot be assumed absent. This drill does not change mailbox write behavior or label the cause of historical repeats. The event protocol can replay unknown union tags; the proof recognizes messages with the full `MessageEvent` schema guard, not by delivery state. Valid event sequences are positive, so a complete replay from zero covers the raw event inventory.

The last failed live run established only that the event total matched and the message total did not. Its numeric comparison values were not retained. That does **not** identify data loss, a torn snapshot or a different actor. The backup source requires both writers stopped before its snapshot copy; this argues against an ordinary concurrent-write snapshot but is not a retrospective proof of every stored row. Actor identity checks and matching event totals likewise do not prove identical contents. The distinct-key projection corrects the comparison's meaning; it does not permit a missing row or claim a live qualification.

Count failures retain `assertionCode`, numeric `expected` (SQLite baseline), `actual` (API replay) and zero-based `mailboxIndex` (inventory position, never a DID), alongside the failure step and last successful step. Numeric fields are nonnegative safe integers and are projected only for assertion faults. New diagnostics cannot reconstruct values lost by an older run. A further live attempt needs separate approval.

## Qualification and follow-ups

Properties cover publication selection, checksum/extraction round trips, marker/inode teardown refusal, symlink containment, required proof gates, failed-run receipts, diagnostic redaction/bounds and diagnostic survival after root deletion. The live qualification passed with user-manager isolation and complete teardown. It qualifies that isolation path, not a rollout of the weekly timer. A cancelled attempt and a later scratch-service startup failure produced complete teardown proofs, not passing restore proofs. Structured-cause properties exercise real Effect failures, defects, interruptions and Rejected send outcomes without sending anything. Offline branch mutants must fail those fault contracts. These diagnostics do not qualify the live API path or authorize another attempt.

## Weekly schedule

The fleet nest stack declares `rat-king-restore-drill.timer` and its user oneshot only when `restoreDrill.weekly` is configured on the deployment desk. Point `weekly.source` at an installed source checkout on the mailbox host (with Node dependencies) and `weekly.stageFile` at its private stage file. That host-local file must also have `restoreDrill.weekly`, the proven drill settings, and the intended `restoreDrill.receipts` path. Keep both the stage file and the receipt directory private. Install the complete candidate checkout at `weekly.source`, not a standalone CLI bundle. The unit checks that `stacks/nest/backup-format.py` is readable there, then its `ExecStart` runs `stacks/nest/cli.ts restore-drill-weekly` using `restoreDrill.node`. That command dispatches through `restore-drill.ts`, which supplies the helper path beside `restore-drill.py` in the same checkout. The parent consumes the helper before starting the sandboxed worker; the worker uses the restored trees only. When the live SeaweedFS argv is unavailable or ambiguous, set the already qualified `restoreDrill.volumeMax` explicitly.

The timer fires Wednesday at 1 PM in `America/Los_Angeles`, including in daylight saving time. It does not catch up after downtime, because a catch-up could land in the backup window. The launcher stays in the user manager's normal view so it can acquire the existing mailbox backup flock and verify teardown. Extracted celld and SeaweedFS only start inside the transient user service with `PrivateUsers=yes`, `PrivateNetwork=yes` and `ProtectControlGroups=private`. The scheduled drill takes the lock before restore work and holds it through cleanup and receipt append. If a backup holds the lock, the scheduled drill records a failure without launching scratch services. Manual `restore-drill` still uses only the existing backup-window and active-unit checks, so do not run it near a backup.

The launcher sends only the run ID, outcome, fixed failure reason and teardown booleans to the user unit journal. Its Python deadline is 3 hours 55 minutes, leaving cleanup time before systemd's 4-hour start timeout. Python handles the deadline and SIGTERM, stops the exact transient worker and records teardown before appending the receipt. If the launcher exits before it can write the receipt, `ExecStopPost` uses systemd's invocation ID and exit status to record the failure. On a hard timeout without a receipt it also tries to stop that invocation's transient worker. It does not claim teardown it could not verify. Keep the configured receipt in a writable private directory outside the backup share and production data, even when the host-local stage file is missing or invalid.

Set `alarm.restoreDrillReceipt` in the alarm worker's private stage file to the same absolute receipt filename on the mailbox host. For the restricted SSH key, replace the former whole-file `@read` mapping with the exact `HostShell.exec` request for `/usr/bin/python3 -I -c <restoreDrillTailScript> <receipt>` from `restore-drill-receipts.ts`. Pin both the script and the filename in the policy. The command opens a regular file read-only and reads at most the last 1 MiB plus a boundary byte; it does not return a clipped receipt as a pass. Connection acquisition and the read share a ten-second deadline.

Use `alarm.owners["backup.restore-drill"]` to route the warning to a desk. The latest nonblank JSONL record determines the reading. A verified pass clears the alarm only if it finished within eight days and the archive was no more than three days old at restore time. Missing, failed, invalid, unreadable, stale, or more than five minutes future-dated evidence warns. Alarm text gives the reason without copying private receipt details. The 11-29 decoder regression fixture preserves the observed receipt fields, times, counts and teardown values with identifiers replaced; it does not include private diagnostics.

### Qualify a changed reader against the live format-4 backup

The pre-landing timer receipt is a baseline for the old release. It cannot qualify new reader code. After landing, before running the candidate drill, do step 0 from the operator context: resolve `portableBackupScript` from the candidate checkout and call the same mailbox `HostShell.exec` used for restore with `['python3', '-c', sourceScript, 'snapshot-reader-probe', '/nonexistent', '/nonexistent']`. Record `Buffer.byteLength(sourceScript, 'utf8')` and require exit 0 and stdout `SNAPSHOT_READER_TRANSPORT_OK`. The probe exits before accessing either path. Stop qualification if it fails.

After deploying the candidate and before the next timer fire, run the following on the mailbox host as the backup service account, outside the backup window. Keep format-5 publication off. Check that the newest completed publication is format 4 and that scratch has room for the drill's free-space floor. Do not proceed if a backup or another drill is running.

```sh
systemctl --user show rat-king-restore-drill.service -p ExecStart -p WorkingDirectory
systemctl --user is-active rat-king-mailbox-backup.service rat-king-restore-drill.service
systemctl --user list-timers rat-king-restore-drill.timer
```

Confirm the loaded service points to the candidate checkout, including `stacks/nest/restore-drill.py` and `stacks/nest/backup-format.py`, not the old checkout. Run the loaded oneshot, not the restore command that swaps production data. The oneshot selects the latest completed snapshot without fallback, holds the backup lock, restores into the configured scratch parent, and starts only its isolated scratch worker.

```sh
systemctl --user start rat-king-restore-drill.service
journalctl --user -u rat-king-restore-drill.service -n 30 --no-pager
```

Match the fresh journal run ID to the private JSONL receipt configured in `restoreDrill.receipts`. Require `status=pass`, the new run's archive ID to identify the latest format-4 publication, successful API proofs, and all three teardown booleans (`rootAbsent`, `unitAbsent`, `processesAbsent`) to be true. On a failure, retain the receipt and have the deployment owner restore the prior reader release before the next timer fire. Do not run a production data restore as part of qualification.

An in-place restore is not part of this runbook. The in-place launcher holds the same nonblocking backup lock as the nightly unit and weekly drill from before fetch through swap and staging cleanup. A busy or missing lock refuses the run before touching staging or stopping a writer. If the restore reports `BACKUP_SNAPSHOT_ROLLBACK_FAILED` or an unknown swap outcome, leave both services stopped. Preserve the reported aside and staging paths and reconcile both data trees with the deployment owner before restarting. A refusal before any rename leaves the format-4 staging intact. After resolving the refusal and confirming the staging is the original private directory, the owner can retry the portable reader's `snapshot-verify` and `snapshot-restore` steps against that staging path instead of fetching the archive again. The normal CLI starts a fresh fetch. For any direct retry, hold the same backup flock across verify, writer stop and swap, and require the script's explicit result before restarting.

To roll back the schedule, disable and stop the timer, not the running drill or production services. Remove `restoreDrill.weekly` from the private deployment settings and `alarm.restoreDrillReceipt` from the alarm settings to retire the declarations and check. Preserve the receipt history.
