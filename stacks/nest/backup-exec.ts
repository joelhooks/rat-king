import { Effect, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";

import type { Interface } from "../../packages/alchemy-nest/src/host-shell.ts";
import { localExec } from "../../packages/alchemy-nest/src/local-exec.ts";

export const captureCommand = Effect.fn("Nest.backup.captureCommand")(
  function* capture(shell: Pick<Interface, "exec">, argv: readonly string[]) {
    const result = yield* shell.exec([
      "sh",
      "-c",
      'exec "$@" 2>&1',
      "backup-control",
      ...argv,
    ]);

    return { ...result, stderr: result.stdout };
  }
);

const publishPause =
  /^BACKUP_PUBLISH_PAUSE step=(?:pack|local-gzip-test|share-copy|share-verify|share-gzip-test) reason=(?:celld|seaweedfs|slice|connections|unavailable) sleepMs=\d+$/u;

export const syncFallback =
  /^BACKUP_SYNC_FALLBACK reason=(?:exit:-?\d+|[A-Z0-9]+|io-error|unavailable) action=global-sync$/u;

const withWarnings =
  (accept: (line: string) => boolean) =>
  (handle: ChildProcessSpawner.ChildProcessHandle) =>
    ChildProcessSpawner.makeHandle({
      ...handle,
      stderr: handle.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter(accept),
        Stream.tap((line) => Effect.logWarning(line)),
        Stream.drain
      ),
    });

const warningExec = (accept: (line: string) => boolean) =>
  localExec.pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        spawner.spawn(command).pipe(Effect.map(withWarnings(accept)))
      )
    )
  );

export const backupExec = Effect.gen(function* backupExec() {
  const shell = yield* localExec;

  const publish = yield* warningExec(
    (line) =>
      publishPause.test(line) || line === "BACKUP_PUBLISH_OOM_BIAS_UNAVAILABLE"
  );

  const precopy = yield* warningExec(
    (line) =>
      syncFallback.test(line) ||
      /^BACKUP_EPOCHS_FULL reason=(?:none-eligible|requested|selection-failed)$/u.test(
        line
      )
  );

  const snapshot = yield* warningExec(
    (line) => line === "BACKUP_EPOCHS_BUDGET" || line === "BACKUP_EPOCHS_FAILED"
  );

  return {
    exec: Effect.fn("Nest.backup.exec")((argv: readonly string[]) => {
      if (argv[0] === "systemctl") {
        return captureCommand(shell, argv);
      }

      if (argv[0] === "python3" && argv[3] === "snapshot") {
        return snapshot.exec(argv);
      }

      if (argv[0] === "python3" && argv[3] === "precopy") {
        return precopy.exec(argv);
      }

      return argv[0] === "python3" && argv.at(-1) === "--guard-publish"
        ? publish.exec(argv)
        : shell.exec(argv);
    }),
  };
});
