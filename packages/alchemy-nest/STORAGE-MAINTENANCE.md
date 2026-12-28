# Filer log retention and storage diagnostics

Code-ready only. The desk deploys this declaration; this change does not deploy it.

## Pinned source findings

The binary remains SeaweedFS **4.48**, pinned in `src/pins.ts`. Source tag `4.48` resolves to `530be3e37337488ecc34d58441e0bc476e121c93`.

- [`weed/filer/filer_notify.go`](https://github.com/seaweedfs/seaweedfs/blob/4.48/weed/filer/filer_notify.go) emits metadata change events and flushes them to `/topics/.system/log/YYYY-MM-DD/HH-MM.<filer-id>`. Changes within the system-log path are excluded from notifications, so retention does not recursively log itself.
- [`weed/filer/filer_notify_append.go`](https://github.com/seaweedfs/seaweedfs/blob/4.48/weed/filer/filer_notify_append.go) assigns log chunks with collection, replication, disk type and growth count. It does **not** pass a TTL to volume assignment or set an entry TTL. A path TTL rule therefore cannot bound these chunks in this version.
- The pinned `weed/command/server.go` and `weed/command/filer.go` expose no metadata-log disable or retention flag. The S3 lifecycle design explicitly describes the metadata log as unbounded without operator retention: [`weed/s3api/s3lifecycle/DESIGN.md`](https://github.com/seaweedfs/seaweedfs/blob/4.48/weed/s3api/s3lifecycle/DESIGN.md).
- The log supports filer metadata subscription/replay, not the mailbox's own durable message log. Neither the mailbox nor celld's pinned source accesses `/topics/.system/log` or the filer subscription API. They use the S3 object interface. This is **not** permission to disable the filer's internal log: SeaweedFS has its own metadata consumers. Seven days is the retained replay window, not an unlimited-history guarantee for those consumers.

## Retention

`ObjectStore.Bucket` declares a mode-600 Python adapter, an hourly user timer and an unenabled, not-started oneshot service invoked by that timer. The service is in `rat-king.slice`, with 128 MiB memory, no swap, 10% CPU, 32 tasks, nice 10 and `Restart=on-failure`. Restarts are limited to three per hour. The timer catches missed calendar runs after downtime.

The adapter completes a bounded, paginated JSON listing of the exact log root before deleting anything. It deletes only canonical UTC date directories **strictly older than today minus seven days**. The boundary day remains, so the window spans between seven and eight days, plus up to one hourly timer interval. Files, invalid dates, encoded paths, nested paths and other prefixes are ignored. An unexpected root, failed request, stalled cursor or page-budget exhaustion fails closed. Requests disable proxies and refuse redirects. Deletion uses the filer's documented `DELETE ?recursive=true`, including chunk deletion, without `ignoreRecursiveError` or `skipChunkDeletion`.

This deletes logical log entries, not raw volume files. Physical reclamation uses SeaweedFS's existing automatic vacuum (server default: 840 seconds, garbage threshold 0.3). No new vacuum job or raw-volume deletion is added. Vacuum must remain enabled and healthy; retention alone cannot prove recovered capacity. Slot exhaustion remains an alarm.

**Deleted is not erased.** After a delete, the content stays on disk until the store compacts that volume, which it does by itself only once 30% of the volume is garbage, and never while the volume is read-only. On a read-only volume the filer reports success, but the volume refuses the delete and still serves the content by chunk id until the volume is repaired and `volume.fsck` has removed it.

## Read-only hawk proposal

Keep `/.well-known/celld/health` and its `200 {"ok":true}` contract unchanged. Do not add a listener. The hawk owner can approve a separate host-side check:

```sh
/usr/bin/python3 "$HOME/.local/share/rat-king/bin/storage-maintenance.py" diagnose
```

It performs **only GET** against the existing loopback master `/dir/status`. JSON includes `observedAt`, `freeVolumeSlots`, `maxVolumeSlots`, `defaultCollectionWritableVolumes` and `alarm`. The writable count matches the empty collection, replication `000`, no-TTL layout. This is the master's current writability view, **not** a successful conditional-write proof and not a check of all bucket collections.

`diagnose` also prints `startOrder` and `storeStartedAt`. They say which part of the running store came up first:

- `right`: the volume server, then the filer. The next stop is clean.
- `wrong`: the filer first. Mail works, but SeaweedFS 4.48 stops its parts in reverse order, so at the next stop the filer can wait for a volume server that is already gone, until systemd kills the store after 90 seconds.
- `unknown`: systemd gave no clear answer, the log lines don't show one clean start, or lines are missing and the socket files can't settle it.

It looks only at the first five minutes of the current start, which it takes from `systemctl show`. The two start lines in the journal count first. If one or both are missing, or the journal can't be read, it compares when the volume server and the filer made their socket files in `/tmp`. Both files must be there, from those five minutes, and not made at the same moment. A journal that dropped the lines or no longer goes back to the start is therefore no reason for `unknown` by itself. Only the main store, `rat-king`, uses the socket files. For any other instance a missing line still gives `unknown`, so judge that only within the first hour after `storeStartedAt`. `startOrder` never changes `alarm` or the exit code.

Proposed hawk cadence: one minute. Alert immediately on `alarm` (free slots **<= 64**, or zero default writable volumes with free slots **< 16**), command failure or unavailable/stale diagnostics. Zero writable volumes with plenty of free slots is not an alarm: the master grows a volume on the first assign. Exit 0 means the counters passed; exit 1 means alarm or unavailable. Treat a missing/malformed signal as unhealthy, never as zero usage. The desk relays this proposal; this packet does not change the hawk.

The hourly retention pass also prints this signal to the journal. At or below the instance's slot floor, `retain` warns with the free slots, maximum, floor and shortfall, then exits 0 if retention and diagnostics succeeded. `diagnose` still exits 1 for the same alarm. Celld's `ExecStopPost` runs the read-only diagnostic on every exit, including startup failure. If free slots are at or below 64, the journal says `storage free-volume slots at or below threshold 64`; if the default collection has no writable volume but slots remain, it says `no writable default-collection volume yet; will grow on first write`. The original celld exception remains intact. The diagnostic's exit status is ignored for celld, preserving its existing failure exit and restart policy.

## Default-collection pre-grow

The default (unnamed) collection holds the filer metadata log, which fills 64 MB volumes. The master only grows a volume when an assign finds none writable, so writable volumes can drain faster than they are replaced. `storage-maintenance.py grow` keeps a buffer.

`<instance>-storage-grow.timer` runs every ten minutes (`OnCalendar=*:0/10`, `Persistent=true`) and starts the oneshot `<instance>-storage-grow.service`, which has the same limits and slice as retention.

- It reads the `diagnose` signal. If `defaultCollectionWritableVolumes < 4` and free slots exceed the floor, it POSTs `MASTER/vol/grow?count=N&replication=000` (no collection, so the default). `N` is at most 8 and leaves the floor intact. It prints one receipt, `{"grew": N, "before": {...}, "after": {...}}`.
- At or below the floor (`min(64, max(2, maxVolumeSlots // 8))`), it skips growth, prints the `{"grew": 0, ...}` receipt, and warns with the free slots, maximum, floor and shortfall. It exits 0.
- A response other than exactly `{"count": N}` with N >= 1, a request error, a redirect or a malformed signal exits 1, except during a fresh store start (below). `diagnose` and `retain` never POST.

## Fresh store start

Both timers are `Persistent=true`, so a missed tick runs within seconds of a restart, before the store can answer. On a restart with existing data, the pinned master holds a leader election (10 to 20 seconds) and the volume server registers on its next heartbeat (up to 5 more). Until then `/dir/status` reports `Free: 0, Max: 0` and the filer refuses connections. Local restarts of the pinned binary took 12 to 22 seconds to register.

`grow` and `retain` treat that as "not ready yet" only when both hold:

- **The signal is what a starting store gives:** exactly `Free: 0, Max: 0`, or a refused connection on the master status or the first log listing. Any other malformed counters fail at once, at any age.
- **The store unit started less than 60 seconds ago.** The proof is systemd's `ExecMainStartTimestampMonotonic` for an active `<instance>-seaweedfs.service`. If that cannot be read, the run fails at once.

The run then polls every second for up to 30 seconds. Once the store answers, it reads the counters again after one more second, because a volume server that is still registering can show too few volumes. If the store is still not ready for the first time, the run prints `store just started (Ns ago) and is not ready after waiting 30s; will try at the next tick` to stderr and exits 0, with nothing grown. `retain` may already have deleted old log days if the filer answered before the counters did.

A run that is still not ready after the wait exits 1 instead when any of these holds:

- **systemd restarted the store itself** (`NRestarts` above 0). A store that crashes, gets ready within the wait and crashes again still passes here; the health digest's restart count covers that.
- **The master is ready but the filer still refuses connections.** On the default instance, `retain` then retries after 60 seconds instead of waiting for its next hourly tick.
- **The run before it also met a store that never got ready, under a different start.** This catches a store or host that is restarted cleanly over and over, where `NRestarts` stays 0.

For the last rule, each wait records the store's start time in `~/.local/state/storage-maintenance/<store unit>.<action>.json`, which survives a reboot. `grow` and `retain` keep separate records, and a run clears its own once it has done its work on a ready store. A run that fails after the store is ready, such as on the growth request, leaves the record for the next good run to clear. The record is written when the wait begins, because restarting the store also kills and restarts a run that is waiting on it. Once three different starts are on record, the run exits 1 without waiting. An unreadable record counts as one earlier start, and a record that cannot be written exits 1. Teardown does not remove these files.

`diagnose` never waits and still exits 1 during a fresh start: celld's stop hook and the hawk use it.

Ship safety: the script is a `RemoteFile` whose digest feeds only the retention and grow units' `restartOn`. Celld lists it in `prepared`, which orders creation but is stripped before diffing and never restarts it. Celld's `restartOn` is its environment and binary digests; the seaweed unit's is its identity and binary digests. The celld and seaweed unit bytes are unchanged (`render-units.test.ts`), so shipping adds the grow service and timer and rewrites the script file only. Existing oneshot retention is already `started: false`.

## Stored-file check

A host crash can leave a file entry whose data never reached the disk, or reached it cut short. The entry still lists, but reading it returns a 500. `chunk-check.py` looks for those entries. Only the dedicated cells stack declares it; the mail store has no part of it, and its units and scripts are unchanged.

`rat-king-chunk-check.timer` fires at 12:05 AM Pacific and hourly from 6:05 AM to 11:05 PM, so nothing runs between 1:00 and 5:45 AM. It does not catch up on missed ticks. Most ticks do nothing. A tick runs the check when:

- the store has started since the last pass (it waits until the store has been up for five minutes), or
- the last pass is a week old, or
- there is no recorded pass, including after a failure. A failing check therefore runs every hour and keeps its unit failed until the data is back or the file is set aside.

The check only sends GET and HEAD. It lists every file under `/buckets/<bucket>`, asks the volume server for each chunk, and names up to 50 problems in the unit's journal as it finds them:

- `MISSING CHUNK in <path>`: the volume server has no such chunk (404).
- `UNREADABLE CHUNK in <path>`: the chunk is there but doesn't read back, such as one cut short by a crash. The volume server answered 500 or above, or broke off its reply.
- `NO ANSWER FOR CHUNK in <path>`: the volume server said nothing for 30 seconds. **This doesn't mean the file is damaged.** The store or its disk may only have stalled.
- `UNLISTED FOLDER <path>`: the folder exists, but the filer can't list it. The filer answers 404 for that as well as for a deleted folder, so the check reads the folder's own entry to tell them apart.

Any of these exits 1. When a chunk is bad, the check reads the entry again, up to three looks one second apart, so a file deleted or rewritten during the check does not count. A refused connection, or a filer timeout, is retried once after two seconds. Any other error also exits 1, with `"checked": false`.

SeaweedFS answers a HEAD for an uncompressed chunk over 1 MiB without checking its data. For any chunk over 512 KiB, or with no size listed, the check sends GET, reads to the end and throws the data away.

SeaweedFS makes a volume read-only after three disk errors in a row, so the check leaves a volume alone after one failed read:

- After an unreadable chunk, for a day.
- After no answer, for 50 minutes, so the next hourly tick asks again. If that gets no answer either, for a day.
- In both cases, only until the store restarts. SeaweedFS keeps its error count in memory, so a restart clears that too.

Until then every tick, and `--now`, still fails and names the file from the saved record. `NOT CHECKED` gives how many other chunks were skipped and when each volume will be read again. It keeps failing the check after the named file has been set aside, because the rest of that volume hasn't been read. The failure is saved before the next read, and if the record can't be written the check fails without reading anything.

**Before you move a named file, request its chunk by hand** and look at the answer:

```sh
curl -s --max-time 60 -o /dev/null -w '%{http_code} %{size_download}\n' 'http://127.0.0.1:<volume port>/<chunk id>'
```

Leave the file alone if you get 200 and that chunk's own `size`, from `http://127.0.0.1:<filer port><path>?metadata=true`. Don't compare it with the file size the check prints: a large file has several chunks. A 404, a 500 or a broken-off reply means the data is bad. No answer within 60 seconds says nothing about the file, so find out why the store has stalled first.

To check a volume again at once, such as after setting a file aside, delete the record below and run the check with `--now`. That needs no store restart, but each deletion costs one more read of any volume that is still bad. Only the first bad file on a volume is named each time, so several take several rounds.

Top-level folders named like `quarantine-20260102` or `<word>-quarantine-20260102` are skipped and counted as `quarantined`. Move a damaged file into one instead of deleting it.

It proves that each chunk answers, not that its contents are right. For a file stored through a chunk manifest it checks the manifest but not the chunks listed inside, and warns. It is not paced for a large store.

A tick while the store is stopped is skipped and doesn't mark the unit as failed. If the store is stopped during a run, systemd stops the check too. That doesn't count as a failure or as a pass, so the next tick starts again. If the store crashes instead, the run fails.

Run it by hand, whether or not it is due, with `/usr/bin/python3 ~/.local/share/rat-king/bin/chunk-check.py --now`. Passes and volume errors are recorded in `~/.local/state/storage-maintenance/<store unit>.chunk-check.json`.

## Capacity-file check

celld keeps one small file in the store, `fleet/capacity-v1.json`, and rewrites it about every ten seconds. While celld can't use that file, paging and balancing are off. Mail doesn't need the file, so nothing else fails. `capacity-check.py` turns that into a failed unit. Only the dedicated cells stack declares it; the mail store has no part of it.

`rat-king-capacity-check.timer` fires every five minutes, at minutes ending in 3 and 8, from 6:03 AM to 12:58 AM Pacific. Nothing runs between 1:00 and 6:00 AM, and a missed look is not caught up. Each look reads the file once through the filer, and once more two seconds later if the first read was bad:

- **A sample five minutes old or less** passes. While celld is refreshing the file, the sample it is replacing counts, as it does for celld.
- **A sample over five minutes old** fails at once.
- **Anything else** is noted, and fails if the next look is bad too: the file is missing, damaged or unreadable, has no sample in it, or holds a server record without the name and expiry celld requires, its sample is dated in the future, or the store doesn't send it within about ten seconds.

Two bad looks count as in a row only when they are at most eight minutes apart. A bad look before the quiet hours therefore never counts as the first of the two after them. If the check was failing at 12:58 AM and the fault is still there, 6:03 AM clears the unit and 6:08 AM fails it again.

A look does nothing for ten minutes after celld or the store starts, and says so with `"looked": false`. A look while either is stopped is skipped and doesn't mark the unit as failed. Stopping either during a look ends the look without a failure.

celld writes the file only once a Worker has been deployed, so a brand-new instance fails this check until its first deploy.

The journal names the fault and the sample's age, never what is in the file. When it alarms, read the journal first:

- **The store gave no answer, or too slowly:** find out why the store has stalled. The file may be fine.
- **Damaged, or the store answered 500:** celld can't replace a file it can't read. Move it into a top-level `quarantine-<date>` folder in the bucket and celld writes a new one within seconds. Don't delete it.
- **Not refreshed:** the file is readable, so look at celld's own log.

It doesn't check the rest of a server record, such as the load figures inside it. celld refuses the whole file when those are malformed, and this check would still call it good. celld drops a server's record once it hasn't been rewritten for 90 seconds, so that lasts only while something keeps writing bad ones.

**A frozen store won't raise this alarm, and can clear one that is already up.** celld keeps restarting while it waits for the store, so systemd never marks it failed and every look is skipped. A skipped look also clears a failed unit, so a cleared alarm isn't proof of a fix: look for a line with `"good": true` in the journal. Watch the store and celld from outside for a freeze.

If you remove the check while it is failed, systemd keeps listing it. Clear that with `systemctl --user reset-failed <instance>-capacity-check.service`.

It reads through the filer, so it doesn't see a fault in the S3 port alone unless the sample goes stale. It keeps its last look in `~/.local/state/storage-maintenance/<celld unit>.capacity-check.json`, and fails if it can't write that.

## Qualification and rollback

The property test runs the real Python functions against fake HTTP responses. It covers generated retention ages, pagination, path confinement, boundary-day preservation, malformed-listing refusal, read-only diagnostics, the alarm edges (free 15, 16, 64, 65), the grow edges (writable 3 and 4, free 64 and 65), grow errors and non-`count` responses, and that `diagnose` never POSTs. `storage-fresh-start.test.ts` runs the default and named scripts on a fake clock with fake systemd answers. It covers a fresh start that becomes ready, one that never does, a crash-restarted store, a filer that never answers, sequences of clean restarts, a store restarted during the wait, a crash while the record is written, a record that cannot be deleted, missing counters long after start, unprovable start times and other malformed counters. It also validates the unit declarations and celld's exit diagnostic hook.

No live rehearsal is authorized. Untested here: live filer deletion and vacuum reclamation, timer execution, systemd stop-hook journaling and hawk consumption. The desk should inspect timer/journal state, run `diagnose`, verify the exact listener gate remains 10, and observe log retention plus capacity recovery after its authorized deploy. Rollback restores the previous declarations and removes the added timer/service/script through Alchemy. Deleted historical log segments cannot be restored by code rollback; mailbox objects are outside the deletion scope.
