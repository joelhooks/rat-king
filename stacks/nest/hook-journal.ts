import { Effect, FileSystem, Path } from "effect";

import { RelayFailure } from "./billing-failure.ts";

const failure = (operation: string) => () => new RelayFailure({ operation });

const syncDirectory = (fs: FileSystem.FileSystem, directory: string) =>
  Effect.scoped(
    fs
      .open(directory, { flag: "r" })
      .pipe(Effect.flatMap((handle) => handle.sync))
  );

const io = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  operation.pipe(Effect.mapError(failure("journal-directory")));

export const durableDirectory = Effect.fn("Hooks.durableDirectory")(
  function* durableDirectory(directory: string, root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    yield* io(fs.makeDirectory(directory, { mode: 0o700, recursive: true }));
    const canonical = yield* io(fs.realPath(directory));

    if (canonical === root || canonical.startsWith(`${root}/`)) {
      return yield* new RelayFailure({ operation: "journal-must-be-external" });
    }

    yield* io(fs.chmod(canonical, 0o700));
    yield* io(syncDirectory(fs, canonical));
    yield* io(syncDirectory(fs, path.dirname(canonical)));

    return canonical;
  }
);

export const noticeOnce = Effect.fn("Hooks.noticeOnce")(function* noticeOnce<
  E,
  R,
>(directory: string, day: string, send: () => Effect.Effect<void, E, R>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const marker = path.join(directory, `refusal-notice-${day}`);

  if (yield* io(fs.exists(marker))) {
    return false;
  }

  yield* send();
  yield* io(fs.writeFileString(marker, day, { mode: 0o600 }));
  yield* io(syncDirectory(fs, directory));

  return true;
});

export const LOCK_NAME = ".hook-relay.lock";

export const acquireRelayLock = Effect.fn("Hooks.acquireRelayLock")(
  function* acquireRelayLock(
    journal: string,
    pid: number,
    alive: (holder: number) => boolean
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(journal, LOCK_NAME);

    const claim = fs
      .writeFileString(file, String(pid), { flag: "wx", mode: 0o600 })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      );

    if (!(yield* claim)) {
      const holder = Number(
        yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
      );

      if (Number.isSafeInteger(holder) && holder > 0 && alive(holder)) {
        return yield* new RelayFailure({ operation: "relay-already-running" });
      }

      yield* fs.remove(file).pipe(Effect.ignore);

      if (!(yield* claim)) {
        return yield* new RelayFailure({ operation: "relay-already-running" });
      }
    }

    yield* Effect.addFinalizer(() =>
      fs.readFileString(file).pipe(
        Effect.flatMap((owner) =>
          owner === String(pid) ? fs.remove(file) : Effect.void
        ),
        Effect.ignore
      )
    );

    return yield* Effect.void;
  }
);
