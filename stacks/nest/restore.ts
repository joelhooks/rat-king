import { Effect, Schema } from "effect";

import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import { must } from "../../packages/alchemy-nest/src/host-shell.ts";
import type { Interface } from "../../packages/alchemy-nest/src/host-shell.ts";
import { backupScript, portableBackupScript } from "./backup-script.ts";
import { nodeService, startMailbox, storeService } from "./backup.ts";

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
    backupRoot: string
  ) {
    const selected = yield* must(shell, [
      "python3",
      "-c",
      backupScript,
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

const Fetched = Schema.Tuple([
  Schema.String.check(
    Schema.isPattern(/^\/\S*\/\.mailbox-restore-[a-f0-9]{32}$/u)
  ),
  SnapshotName,
]);

export const restoreSnapshot = Effect.fn("MailboxRestore.snapshot")(
  function* restoreSnapshot(
    shell: Pick<Interface, "exec">,
    dataRoot: string,
    backupRoot: string,
    selected?: string
  ) {
    const sourceScript = yield* portableBackupScript;

    const command = (action: string, ...args: readonly string[]) => [
      "python3",
      "-c",
      sourceScript,
      action,
      dataRoot,
      backupRoot,
      ...args,
    ];

    const script = (action: string, ...args: readonly string[]) =>
      must(shell, command(action, ...args));

    const [local, source] = yield* Schema.decodeUnknownEffect(Fetched)(
      (yield* script(
        "snapshot-fetch",
        ...(selected === undefined ? [] : [selected])
      ))
        .trim()
        .split(" ")
    ).pipe(Effect.mapError(() => refuse("Malformed restore snapshot fetch")));

    yield* script("snapshot-verify", local);

    yield* must(shell, ["systemctl", "--user", "stop", nodeService]);
    yield* must(shell, ["systemctl", "--user", "stop", storeService]);

    const swap = yield* shell
      .exec(command("snapshot-restore", local))
      .pipe(
        Effect.mapError(() =>
          refuse(
            `Snapshot swap outcome unknown; mailbox left stopped. Inspect restore staging at ${local} and aside directories before starting services.`
          )
        )
      );

    const outcome = swap.stdout.trim();

    if (swap.code !== 0) {
      const aside = /^BACKUP_SNAPSHOT_ROLLBACK_FAILED (?<path>.+)$/u.exec(
        outcome
      )?.groups?.path;

      if (aside !== undefined) {
        return yield* refuse(
          `Snapshot rollback failed; mailbox left stopped. Inspect ${aside} and ${local} before starting services.`
        );
      }

      if (
        outcome !== "BACKUP_SNAPSHOT_UNCHANGED" &&
        outcome !== "BACKUP_SNAPSHOT_ROLLED_BACK"
      ) {
        return yield* refuse(
          `Snapshot swap outcome unknown; mailbox left stopped. Inspect restore staging at ${local} and aside directories before starting services.`
        );
      }

      yield* startMailbox(shell);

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
      return yield* refuse(
        `Snapshot swap outcome unknown; mailbox left stopped. Inspect restore staging at ${local} and aside directories before starting services.`
      );
    }

    yield* startMailbox(shell);

    yield* Effect.log("MAILBOX_SNAPSHOT_RESTORED", source, outcome);

    return yield* Effect.void;
  }
);

export const restoreOwnedData = Effect.fn("MailboxRestore.restoreOwnedData")(
  function* restoreOwnedData(
    shell: Interface,
    dataRoot: string,
    request: RestoreRequest
  ) {
    yield* must(shell, [
      "python3",
      "-c",
      backupScript,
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
