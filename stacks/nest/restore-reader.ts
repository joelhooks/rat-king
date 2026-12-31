import { refuse } from "@rat-king/alchemy-nest/host-operations";
import { Effect, FileSystem } from "effect";

import { portableBackupScript } from "./backup-script.ts";

const progress = String.raw`def restore_progress(phase):
    # Logging failure must never interrupt rollback or mask a completed rename.
    journal = os.environ.get('RAT_KING_RESTORE_JOURNAL')
    if journal:
        try:
            with open(journal, 'a', encoding='utf-8') as events:
                events.write(phase + '\n')
                events.flush()
                os.fsync(events.fileno())
        except OSError:
            print('BACKUP_RESTORE_PROGRESS_UNAVAILABLE', file=sys.stderr, flush=True)


`;

const hooks = [
  [
    "    print('SNAPSHOT_READER_TRANSPORT_OK')",
    `    for name in WRITERS:
        writer_assertions(name)
    print('SNAPSHOT_READER_TRANSPORT_OK')`,
  ],
  [
    "if operation not in {'snapshot', 'precopy',",
    `if operation == 'snapshot-reconcile':
    reconcile_restore(pathlib.Path(sys.argv[4]))
    sys.exit(0)
if operation not in {'snapshot', 'precopy',`,
  ],
  [
    "def restore_with_backup_lock(lock, selected):",
    `${progress}def restore_with_backup_lock(lock, selected):`,
  ],
  [
    "        no_links(lock)\n        fd = os.open(lock,",
    `        if len(selected) != 1 or not re.fullmatch(BACKUP_NAME, selected[0]):
            return refuse_restore('archive-required')
        no_links(lock)
        fd = os.open(lock,`,
  ],
  [
    "            return subprocess.run([sys.executable, '-c', sys.orig_argv[2], action,",
    `            restore_progress(action)
            return subprocess.run([sys.executable, '-I', __file__, action,`,
  ],
  [
    "        local, source = parts",
    `        local, source = parts
        if selected != [source]:
            return refuse_restore('invalid-fetch-receipt')
        restore_progress('fetched')`,
  ],
  [
    "        print('BACKUP_SNAPSHOT_STAGE '",
    `        restore_progress('verified ' + staging.name)
        print('BACKUP_SNAPSHOT_STAGE '`,
  ],
  [
    `        for unit in ('rat-king-celld.service', 'rat-king-seaweedfs.service'):
            if subprocess.run(['systemctl', '--user', 'stop', unit], stdout=sys.stderr, pass_fds=(fd,)).returncode != 0:
                return refuse_restore('stop-failed')

        return step('snapshot-restore', local).returncode`,
    "        return guarded_swap(lock, fd, step, local)",
  ],
  [
    "    except BaseException:\n        print('BACKUP_SNAPSHOT_UNCHANGED', flush=True)",
    `    except BaseException as failure:
        restore_failure('prepare swap', failure)
        print('BACKUP_SNAPSHOT_UNCHANGED', flush=True)`,
  ],
  [
    "        aside.mkdir(mode=0o700)",
    `        aside.mkdir(mode=0o700)
        restore_progress('aside ' + aside.name)
        mark_move_intent()`,
  ],
  [
    "                    moved.append(name)",
    `                    moved.append(name)
                    restore_progress('moved ' + name)`,
  ],
  [
    "                installed.append(name)",
    `                installed.append(name)
                restore_progress('installed ' + name)`,
  ],
  [
    "                moved.append(name)\n        extracting = True",
    `                moved.append(name)
                restore_progress('moved ' + name)
        extracting = True
        restore_progress('extracting')`,
  ],
  [
    "            # Never rely on the operator's umask.",
    `            restore_progress('checking ' + name)`,
  ],
  [
    "            rollback_ok = True",
    `            restore_failure('install or verify', original)
            restore_progress('rolling-back')
            rollback_ok = True`,
  ],
  [
    "        if not extracting and not moved:",
    `        if not extracting and not moved:
            restore_failure('move first original', original)`,
  ],
  [
    "        try:\n            if extracting:",
    `        restore_failure('extract or verify', original)
        restore_progress('rolling-back')
        try:
            if extracting:`,
  ],
] as const;

export const fileRestoreReader = Effect.gen(function* fileRestoreReader() {
  let reader = yield* portableBackupScript;

  for (const [slot, replacement] of hooks) {
    if (reader.split(slot).length !== 2) {
      return yield* refuse(
        "Restore reader boundary changed. Requalify before running."
      );
    }

    reader = reader.replace(slot, () => replacement);
  }

  const fs = yield* FileSystem.FileSystem;

  const fence = yield* fs.readFileString(
    `${import.meta.dirname}/restore-interlock.py`
  );

  return `${fence}\n${reader}`;
});
