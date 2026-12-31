import { Effect, Schema } from "effect";

import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import { must } from "../../packages/alchemy-nest/src/host-shell.ts";
import type { Interface } from "../../packages/alchemy-nest/src/host-shell.ts";
import { syncFallback } from "./backup-exec.ts";
import { backupScript } from "./backup-script.ts";
import { backupLockPath } from "./backup-units.ts";
import { startMailbox } from "./backup.ts";
import { installRestoreFile } from "./restore-transfer.ts";

export { restoreDrill } from "./restore-drill.ts";

export interface RestoreRequest {
  readonly backupRoot: string;
  readonly source: string;
}

const SnapshotName = Schema.String.check(
  Schema.isPattern(/^[0-9TZ.]+-[a-f0-9]{32}$/u)
);

export const preflightRestore = Effect.fn("MailboxRestore.preflight")(
  function* preflightRestore(
    shell: Interface,
    dataRoot: string,
    backupRoot: string,
    home: string
  ) {
    const reader = yield* installRestoreFile(
      shell,
      home,
      "legacy.py",
      backupScript
    );

    const selected = yield* must(shell, [
      "python3",
      "-I",
      reader.path,
      "restore-preflight",
      dataRoot,
      backupRoot,
    ]);

    const source = yield* Schema.decodeEffect(SnapshotName)(
      selected.trim()
    ).pipe(
      Effect.mapError(() => refuse("Malformed restore snapshot selection"))
    );

    return { backupRoot, source } satisfies RestoreRequest;
  }
);

const singleStatusLine = (stdout: string) => {
  const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;

  return line.includes("\n") || line.includes("\r") ? undefined : line;
};

const reportedStage = (stderr: string, dataRoot: string) =>
  /^BACKUP_SNAPSHOT_STAGE (?<path>.*\/\.mailbox-restore-[a-f0-9]{32})$/mu.exec(
    stderr
  )?.groups?.path ?? dataRoot;

const restoreWarnings = Effect.fn("MailboxRestore.warnings")(
  function* restoreWarnings(diagnostics: string) {
    const lines = diagnostics.split(/\r?\n/u);
    const stopped = "BACKUP_SYNC_FAILED reason=io-error action=restore-stopped";

    for (const line of lines) {
      if (syncFallback.test(line) || line === stopped) {
        yield* Effect.logWarning(line);
      }
    }

    return lines.includes(stopped);
  }
);

const beforeSwapFailure = Effect.fn("MailboxRestore.beforeSwapFailure")(
  function* beforeSwapFailure(
    outcome: string,
    local: string,
    writeFailed: boolean,
    record: (event: string) => Effect.Effect<void>
  ) {
    const blocked = /^BACKUP_SNAPSHOT_NOT_RUN (?<reason>[a-z-]+)$/u.exec(
      outcome
    )?.groups?.reason;

    if (blocked !== undefined) {
      yield* record(`refused ${blocked}`);

      if (blocked !== "stop-failed") {
        yield* record("not-run");
      }

      if (blocked === "fetch-failed" && writeFailed) {
        return yield* refuse(
          "The disk reported a write error, so the restore stopped early. It did not stop mail or change any live mail data. Check whether mail is running, and check the disk. One old disk error can cause this. Check the run status and obtain approval before retrying with a new request ID. If it fails the same way twice, treat the disk as faulty."
        );
      }

      return yield* refuse(
        `Snapshot swap did not run (${blocked}); no restart attempted. Inspect ${local} if needed.`
      );
    }

    return yield* Effect.void;
  }
);

export const restoreSnapshot = Effect.fn("MailboxRestore.snapshot")(
  function* restoreSnapshot(
    shell: Pick<Interface, "exec">,
    dataRoot: string,
    backupRoot: string,
    home: string,
    selected: string,
    reader: string,
    record: (event: string) => Effect.Effect<void> = () => Effect.void,
    verifyOriginals: Effect.Effect<
      void,
      ReturnType<typeof refuse>
    > = Effect.void
  ) {
    const unknown = () =>
      refuse(
        `Snapshot swap outcome unknown; mailbox not restarted. Inspect restore staging and aside directories under ${dataRoot} before starting services.`
      );

    const swap = yield* shell
      .exec(
        [
          "python3",
          "-I",
          reader,
          "snapshot-restore-locked",
          dataRoot,
          backupRoot,
          backupLockPath(home),
          selected,
        ],
        { redactions: [] }
      )
      .pipe(Effect.mapError(unknown));

    const diagnostics = swap.stderr ?? "";

    const writeFailed = yield* restoreWarnings(diagnostics);

    const outcome = singleStatusLine(swap.stdout);

    if (outcome === undefined) {
      return yield* unknown();
    }

    const local = reportedStage(diagnostics, dataRoot);

    if (writeFailed) {
      yield* record("disk-write-error");
    }

    if (swap.code !== 0) {
      if (outcome === "BACKUP_SNAPSHOT_CLEANUP_FAILED") {
        const warning =
          "Complete pair, marker absent but cleanup failed. Keep backup and release idle. Check restore-status and guards with owner before approved restore-reconcile.";

        yield* record(warning);

        return yield* refuse(warning);
      }

      if (outcome === "BACKUP_SNAPSHOT_LOCK_RETAINED") {
        const warning =
          "WRITER LOCK: complete data pair, but sync or unlock failed. Running services may not come back after a stop. Keep backups and releases idle. Inspect restore-status and disk with owner before approved restore-reconcile.";

        yield* record(warning);

        return yield* refuse(warning);
      }

      yield* beforeSwapFailure(outcome, local, writeFailed, record);

      const aside = /^BACKUP_SNAPSHOT_ROLLBACK_FAILED (?<path>.+)$/u.exec(
        outcome
      )?.groups?.path;

      if (aside !== undefined) {
        yield* record(
          "rollback-failed: leave both writers stopped; inspect aside and staging"
        );

        return yield* refuse(
          `Snapshot rollback failed; mailbox left stopped. Inspect ${aside} and ${local} before starting services.`
        );
      }

      if (
        outcome !== "BACKUP_SNAPSHOT_UNCHANGED" &&
        outcome !== "BACKUP_SNAPSHOT_ROLLED_BACK"
      ) {
        return yield* unknown();
      }

      yield* record(outcome);
      yield* startMailbox(shell);
      yield* verifyOriginals;
      yield* record("originals-restarted");

      return yield* refuse(
        outcome === "BACKUP_SNAPSHOT_UNCHANGED"
          ? `Snapshot swap did not begin. Staged backup retained at ${local}.`
          : "Snapshot swap failed; previous mailbox data restored."
      );
    }

    if (
      !/^BACKUP_SNAPSHOT_RESTORED \.mailbox-restore-aside-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{32}$/u.test(
        outcome
      )
    ) {
      return yield* unknown();
    }

    yield* record(outcome);
    yield* startMailbox(shell);

    if (diagnostics.includes("Snapshot restored; could not remove staging")) {
      yield* record("cleanup-warning: inspect retained staging");
      yield* Effect.logWarning(
        "Snapshot restored; could not remove staging",
        local
      );
    }

    yield* Effect.log("MAILBOX_SNAPSHOT_RESTORED", outcome);

    return yield* Effect.void;
  }
);

export const restoreOwnedData = Effect.fn("MailboxRestore.restoreOwnedData")(
  function* restoreOwnedData(
    shell: Interface,
    dataRoot: string,
    request: RestoreRequest,
    home: string
  ) {
    const reader = yield* installRestoreFile(
      shell,
      home,
      "legacy.py",
      backupScript
    );

    yield* must(shell, [
      "python3",
      "-I",
      reader.path,
      "restore",
      dataRoot,
      request.backupRoot,
      request.source,
    ]);
    yield* Effect.log(
      "MAILBOX_DATA_RESTORED_IN_OWNED_DIRECTORIES",
      request.source
    );
  }
);
