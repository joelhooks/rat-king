# Mailbox backup design

## Why a filesystem snapshot

The previous backup exported the bucket through S3, one object at a time. The live store holds about 345,000 small objects. Four rounds of fixes each hit a new limit: page-cache OOM, a 30-minute timeout, the 15-second final-delta budget and a 2-hour publication hang. The data itself is small and local: `celld/` is about 53 MB and `seaweedfs/` about 1.3 GB, both on local NVMe. A stopped copy of both directories takes seconds, regardless of object count.

## Consistency and stop time

Before anything stops, the job checks the SMB mount, both units' health, and free space. With no archive root that is at least three times the data size on the data filesystem. With `RAT_KING_BACKUP_ARCHIVE_ROOT`, a separate mounted filesystem, each side needs the logical data bytes plus 4 KiB per tree entry and a 5% growth reserve (at least 1 GiB): the data filesystem holds the sparse copy (at most the logical bytes), its JSON records and the restart marker, and the archive root holds the gzip archive (at most the logical bytes plus tar framing). It walks both data directories, refusing symlinks and special files, and refuses known key filenames under `celld/`. It then creates a staging directory and makes a warm copy with the mailbox running. Precopy gets 25 minutes plus one minute per started GiB above 100 GiB from preflight, capped at 90 minutes. The runner supplies the script's alarm budget, ten seconds shorter than its outer timeout. Exceeding the computed capacity warns in the journal and health digest; an actual timeout fails before arming or stopping mail. After precopy completes, the script records its monotonic completion and the runner arms a durable restart marker. Arming refuses a missing unit start timestamp or an invalid, pre-unit, future or twenty-minute-old completion. It also requires the full stop/restart allowance to fit before the maintenance deadline, then rechecks both deadlines after marker fsync. The deadline uses [`backupStopBudgetMs`](backup-limits.ts): maximum precopy plus arm slack plus stop/restart allowance, measured from the validated unit start. The alarm cover uses the same bound and ends earlier if the unit exits. Manual backups use that same unit-relative cover. The unit has a ten-hour global cap; that does not promise that byte-scaled pack and transfer limits fit cumulatively.

The stopped window is:

1. Stop celld, then SeaweedFS. Both must report `inactive` with `Result=success`. A failed or timed-out shutdown refuses the copy.
2. Copy `seaweedfs/` and `celld/` into staging. Each file is a reflink (`FICLONE`) where the filesystem supports it, so no data is written. Otherwise the copy writes only the source's data extents (`SEEK_DATA`/`SEEK_HOLE`) through the shared writer, which fsyncs and drops file cache every 8 MiB, then truncates to the source size so holes stay holes. Modes and timestamps are preserved. The copy stays on the data filesystem even with an archive root. Measured on CT 360 on 2026-12-19: celld rewrites a hot set of about 9.3 GB inside ten minutes and about 2,000 SeaweedFS volumes are appended within an hour, so the stopped delta is several GB plus two cold 64 KiB guard reads per appended volume. The archive disk (`sda`, rotational) wrote 117 MB/s with an fsync every 8 MiB and took 5 ms per cold 64 KiB read, which would add about 100 s to a stopped snapshot that already took 71 to 146 s on NVMe against the former 150 s budget. Pack is CPU-bound and needs about 6 MB/s for the 88 GB Dec 18 archive; that disk wrote 49 MB/s with pack's 2 MiB fsync window and read 201 MB/s cold. Celld's epoch databases are mostly holes (one sampled at 2.61 GB logical held about 1.1 MB), so writing only data keeps the stopped copy proportional to changed allocated bytes, not logical size.

   Files copied while stopped are not hashed inside the window. Their entries record a pending checksum, and `pack` seals it from the private staged copy after restart, before the full staged-tree verification. That is the same assurance precopied files already have: their checksum is also the staged copy's hash. What the window gives up is a byte comparison of the staged copy against the stopped source; the count, byte and per-file size checks remain.

3. Compare file count, directory count and total bytes of each copy with its source. A mismatch fails the backup.
4. Start SeaweedFS, then celld. Each `systemctl start` returns only after the unit's `ExecStartPost` health gate passes; the job then checks `is-active`. Celld starts exactly once on the success path.
5. Disarm the marker and log `BACKUP_STOP_MS`.

Copy and verification have a 20-second Python alarm and a 30-second outer bound. The target for the whole outage, including graceful stops and guarded starts, is well under 30 seconds. Only the live run can measure it.

SeaweedFS and celld are both stopped, so the copy is a consistent cut of everything they persist. This replaces the S3-level reconciliation. It does not depend on SeaweedFS listing semantics or object count.

## Recovery

Recovery covers the stopped window only. Any failure or interruption between the first stop and the disarm runs an uninterruptible recovery: start SeaweedFS, then celld, then disarm. The systemd `ExecStopPost` hook independently checks the marker after a worker error, timeout, OOM or SIGKILL, and starts both units in the same order. A failed start preserves the marker and fails the hook. The startup gate is never bypassed.

**2026-10-09 recovery failure.** The old runner wrapped publication inside the same `onError` as the stopped window. When `TimeoutStartSec` fired at 12:00:37Z, systemd sent SIGTERM to the whole unit cgroup. The interrupted runner then entered recovery even though celld had restarted hours earlier and the marker was already disarmed. The effect platform reports a child that exits by signal as `HostError {exec, "Local command failed"}`. That matches the logged `BACKUP_RECOVERY_FAILED`. Recovery never needed to run then. Now publication failures abandon the publication without touching a unit. The lifecycle machine has no `failed` transition outside the stopped window.

## Publication

The mailbox waits for HTTP 200 from celld after recovery disarms. The fleet supplies the worker health URL. Without a URL the runner requests `http://127.0.0.1:18787/.well-known/celld/health`. It checks every 10 seconds for three continuous minutes of quiet. A failed health check, missing sample, changed cgroup, or growth in either service's `high`, `max`, `oom` or `oom_kill` counters restarts the window. So do rising shared-slice `max` or `oom` events where available. Five or more connection failures or timeouts in the last 20 seconds count as a spike. Celld batches failures, so we count `since_last`, not just journal lines.

After 30 minutes the runner warns and attempts publication anyway. Each poll saves its counters atomically in staging so the first pack read can detect changes since the last poll, even on timeout. `BACKUP_PUBLISH_GATE` and the mailbox manifest's `publishGate` record `waitedMs` and `timedOut`. The digest reports `publishWaitMs`, `publishTimedOut` and `publishPauses` when the invocation has a gate receipt. The separate cells target retains its health wait, one-minute settle and existing buffer sizes.

During each mailbox archive pass, the reader checks pressure between chunks. A spike pauses reads for 10 seconds, logs `BACKUP_PUBLISH_PAUSE` and checks again. A missing probe gets one pause per outage per pass. Other probes still run. Sleep counts against that step's existing timeout. Each guarded subprocess raises its own OOM score adjustment to prefer losing the stream over killing a mail service, where permitted. Neither polling nor that preference guarantees protection against a sudden allocation.

1. **Pack:** a streaming gzip level 1 tar (PAX) of `seaweedfs/` and `celld/` in staging. SHA-256 is computed over the compressed bytes as they are written. The mailbox writer fsyncs and drops cache every 2 MiB. Copies use 256 KiB chunks and a single stream.
2. **Local `gzip -t`** of the archive.
3. **Share open:** create the hidden `.mailbox-publish-<timestamp>-<hex>` directory.
4. **Share copy:** copy with 8 MiB mailbox windows, hashing the bytes written, then compare with the local hash.
5. **Share manifest:** write and fsync a format-4 manifest, rename it into place and sync the directory.
6. **Share commit:** rename the directory to its final dated name and sync the parent. The rename is the publication boundary. An occupied final name is refused.
7. **Share verify:** read the published archive back over the share and compare its size and SHA-256 with the local archive.
8. **Share `gzip -t`** on the published archive.
9. **Cleanup**, only after 7 and 8 pass.

Every step that can touch the share runs as its own process under its own Effect timeout: 60 seconds for metadata steps, and 120 seconds plus one second per MiB for whole-archive passes. Interruption signals the child's process group and waits at most one second. A process stuck in uninterruptible CIFS I/O can outlive that wait, but the runner no longer waits for it.

The runner logs `BACKUP_PACK pauses=N` after a guarded pack, including a timed-out attempt. It counts ten-second pressure waits entered, not completed sleeps. An unreadable counter reports `unknown` without changing the pack result.

Pack allows 45 minutes plus 84 seconds for each started GiB above 40 GiB, using the combined uncompressed bytes in the captured snapshot. `BACKUP_PACK_LIMIT` records those bytes and the limit in milliseconds. At 88.2 GiB this allows 94 minutes, above the observed 47–50 minute pack-to-publication runs. At 200 GiB it allows 205 minutes. The 30-minute mailbox gate precedes that budget. Both count toward the existing ten-hour `TimeoutStartSec` in [the backup service](backup-units.ts). The four archive-pass limits are runaway guards, not cumulative budgets, and can individually exceed the unit timeout. The unit remains the outer cap. The backup worker uses `MemoryHigh=3G` and `MemoryMax=4G`.

A failure before the commit rename leaves only a hidden directory, which is never a restore candidate. A failure after the rename (a verification mismatch) leaves a dated directory with a manifest. Cleanup preserves it for operator inspection, and the job reports failure.

### Format 4

A backup directory contains `mailbox.tar.gz` and `manifest.json`:

```json
{
  "format": 4,
  "createdAt": "<timestamp>",
  "version": "<version>",
  "commit": "<commit>",
  "sha256": { "mailbox.tar.gz": "<hex>" },
  "bytes": { "mailbox.tar.gz": 0 },
  "trees": {
    "celld": { "files": 0, "directories": 0, "bytes": 0 },
    "seaweedfs": { "files": 0, "directories": 0, "bytes": 0 }
  }
}
```

### Secret boundary change

The logical export excluded `fleet/peer-auth.json` and scanned every object for the store's S3 credentials. A raw copy of `seaweedfs/` cannot do either. The archive now contains the internal peer key and every bucket object. Configuration, the S3 credential file (`s3.json`), `celld.env`, client private keys and Alchemy state live outside the data root and stay excluded. The known-key filename check still applies to `celld/`. **Treat the share as secret-bearing.**

## The 2026-10-09 publication hang

Evidence from the 10:00Z run: compression finished locally by 10:05Z, and nothing appeared on the share, not even the hidden temporary directory. The old publisher created that directory only after it had validated both compressed archives locally. The process was therefore stuck in that local validation, before any CIFS call. Validation walked about 345,000 objects through a SQLite seen-set and a per-object tar read. It used about 80 seconds of CPU in 2 hours, so it was blocked, not computing. The unit's peak of 167–175 MB was above `MemoryHigh=128M`. That points to memory.high reclaim throttling, which the host owner suspects. A CIFS stall did not cause this run, because CIFS was never touched. The cause is inferred, not proven.

The new path removes that validation entirely. Publication reads one file sequentially, with bounded windows. The job logs the unit cgroup's `memory.events` (including the `high` count), `memory.pressure`, `memory.current`, `memory.peak`, `memory.high`, and the `anon`, `file`, `file_dirty` and `file_writeback` fields of `memory.stat`. It logs them before the stop and at the start and end of publication, so the next run settles the question. Memory limits are unchanged: `MemoryHigh=128M`, `MemoryMax=256M`, zero swap, 25% CPU and 64 tasks in `rat-king.slice`. If the logs show `high` events climbing during publication, the next step is to run publication in its own transient unit with a looser `MemoryHigh`. The brief allows that; this packet does not do it.

## Restore

The [restore commands](README.md) transfer the portable reader and recovery runner by stdin. Each private, digest-named file is read back by SHA-256 before use. The plain backup template stays pinned for the nightly job; only the file reader gets the file-based child invocation and swap checkpoints. A missing or ambiguous template slot stops qualification.

Admission serializes creation of a private request directory under `~/.config/rat-king/restores`. An accepted request remains claimed even if the SSH call ends before the service is started. The host owns `rat-king-restore-<request>.service`. Its append-only progress file records observed steps, not permission to resume them. A last recorded step can predate a crash. Read status and inspect the journal before any manual intervention. No status command starts or stops services.

After verification the reader records the original directory identities, syncs two inert systemd user drop-ins, reloads and verifies their exact typed assertions, then publishes and syncs a request-specific writer lock before either stop. Each writer asserts that the lock is absent. The manager must report both assertions before the first stop. This blocks boot and explicit starts, including backup recovery and release starts. It does not stop a timer from firing. The nightly runner requires active writers and must fail with stopped writers. Do not deploy, back up or restart through an unresolved restore.

Status shows a remaining lock first. Preserve it across a crash. With the owner, verify the complete pair against the archive or both originals and account for any post-boot writes before authorizing manual recovery. Never delete the lock just to retry. Only an exact successful restore receipt or confirmed original pair (unchanged or completely rolled back) permits syncing the data filesystem, removing the lock and drop-ins, reloading and verifying removal before restart. If arming or stopping fails before the first move, clean up the fence, reload and check the originals through startup and listeners. A failed unlock must not start either writer. Before the first rename the child syncs a move-intent file. Only a proven complete pair gets a durable identity receipt after data sync. The [separately approved reconciliation job](README.md#recover-an-interrupted-restore) takes the same request and backup locks and checks these files. It cannot replay the swap.

The host reader holds the existing nonblocking backup lock from before fetch through swap and cleanup:

1. While the mailbox serves: copy the named format-4 archive from the share to `.mailbox-restore-<hex>/` under the data root. Check its SHA-256 against the manifest. Inflate every member with CRC checking, allowing only regular files and directories under `celld/` and `seaweedfs/`, and compare counts and bytes with the manifest.
2. Stop celld, then SeaweedFS.
3. Re-hash the local archive. Move the current `celld/` and `seaweedfs/` into `.mailbox-restore-aside-<timestamp>-<hex>/`. Unpack with Python's `data` filter, directories at 700 and files at 600. Check counts and bytes again.
4. If unpacking fails, move the partial trees aside as `partial-*` and move the previous directories back.
5. Only an explicit restored, unchanged or rolled-back result with the matching exit code permits starting SeaweedFS, checking active, starting celld and checking active. On restore success run the exact-listener gate on the host. On a mismatch, leave a serving mailbox up; otherwise attempt the standard listener cleanup. Never infer a successful swap from a process exit alone.

Only `restored` means success. `originals-restarted` means the restore failed but the original pair started. `not-run` means the reader refused before swap and did not attempt recovery. A failed stop requires checking original recovery. Failed rollback, failed restart, ambiguous outcome or interrupted job requires inspection, not automatic retry.

The aside directory is never deleted automatically. The restored data matches the S3 credentials in the host's existing configuration only when the snapshot came from the same deployment. A fresh host must deploy first and must have the same `s3.json`, or SeaweedFS will hold buckets the new credentials cannot read. That case is not qualified.

### Old formats

`restore` (fresh target) still reads format-2 and format-3 logical backups and format-1 object indexes, through the unchanged import path. It refuses to run when the newest complete backup is format 4, so it cannot silently pick an older backup. Retaining it costs nothing beyond keeping the existing reader. The S3 export (pre-copy, final delta and pack) is removed; nothing else used it. Commit `eb78405` is the last commit that can _write_ format 3.

## Cleanup

After a verified publication only, cleanup removes:

- `.mailbox-backup-<32 hex>` archive directories under the archive root that hold only `mailbox.tar.gz`, and local `.mailbox-backup-<32 hex>` staging directories whose children are only names the job writes (old export files, `snapshot.json`, `archive.json`, `mailbox.tar.gz`, and the `celld`/`seaweedfs` copy trees);
- local `.rk-backup-mem-<8 digits>.log` regular files;
- hidden `.mailbox-publish-*` directories, and dated directories without a manifest, whose children are only known publication filenames. This includes empty ones such as the 2026-10-09 03:27Z partial.

It does not follow symlinks and preserves foreign files and any directory with a foreign child. It never removes a dated directory with a manifest, or anything under `.mailbox-restore-*`.

## Local synthetic measurement

On uncapped macOS (APFS, with no `FICLONE`, so the real-copy path ran):

- celld: 2,000 files in 50 directories, 53,248,000 bytes.
- seaweedfs: 40 files, 1,343,488,000 bytes; volumes half random, half zero.
- Copy and verify of both trees: 1.405 s.
- Pack: 12.194 s, producing a 729,082,938-byte archive.
- Local share copy: 0.615 s. Readback verify: 0.282 s.

These are not capped Linux, CIFS or stop/start measurements. Real volumes compress differently. On Linux the copy uses a reflink only on filesystems that support it (XFS, Btrfs). On ext4 it copies.

## Qualification still required

Local tests drive a fake host model and real files. They are not deployment proof. The desk must:

- measure the stop and start time on the host;
- check that SeaweedFS's graceful stop reports `Result=success`;
- read the memory telemetry from the first run;
- take a manual backup and verify it on the share;
- run `restore-snapshot` in an approved drill and prove that a previously registered recipient decrypts pre-backup mail;
- exercise SIGTERM, SIGKILL and OOM recovery.

No deployment is authorized by this packet.
