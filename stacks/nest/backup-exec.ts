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

const withPublishWarnings = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  ChildProcessSpawner.makeHandle({
    ...handle,
    stderr: handle.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter(
        (line) =>
          publishPause.test(line) ||
          line === "BACKUP_PUBLISH_OOM_BIAS_UNAVAILABLE"
      ),
      Stream.tap((line) => Effect.logWarning(line)),
      Stream.drain
    ),
  });

export const backupExec = localExec.pipe(
  Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    ChildProcessSpawner.make((command) =>
      spawner.spawn(command).pipe(Effect.map(withPublishWarnings))
    )
  ),
  Effect.map((shell) => ({
    exec: Effect.fn("Nest.backup.exec")((argv: readonly string[]) =>
      argv[0] === "systemctl" ? captureCommand(shell, argv) : shell.exec(argv)
    ),
  }))
);
