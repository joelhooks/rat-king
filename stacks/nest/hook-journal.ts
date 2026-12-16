import { DatabaseSync } from "node:sqlite";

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

const directoryChain = (path: Path.Path, directory: string) => {
  const chain = [directory];
  let current = directory;

  while (path.dirname(current) !== current) {
    current = path.dirname(current);
    chain.push(current);
  }

  return chain;
};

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

    yield* Effect.forEach(directoryChain(path, canonical), (entry) =>
      io(syncDirectory(fs, entry))
    );

    return canonical;
  }
);

const pacificFormat = new Intl.DateTimeFormat("en-CA", {
  day: "2-digit",
  month: "2-digit",
  timeZone: "America/Los_Angeles",
  year: "numeric",
});

export const pacificDay = (millis: number) => {
  const parts = new Map(
    pacificFormat
      .formatToParts(millis)
      .map(({ type, value }) => [type, value] as const)
  );

  const part = (type: "year" | "month" | "day") => parts.get(type) ?? "";

  return `${part("year")}-${part("month")}-${part("day")}`;
};

export const noticeAtLeastOnce = Effect.fn("Hooks.noticeAtLeastOnce")(
  function* noticeAtLeastOnce<E, R>(
    directory: string,
    day: string,
    send: () => Effect.Effect<void, E, R>
  ) {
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
  }
);

export const LOCK_NAME = ".hook-relay.lock.sqlite";

export const acquireRelayLock = Effect.fn("Hooks.acquireRelayLock")(
  function* acquireRelayLock(journal: string) {
    const path = yield* Path.Path;
    const file = path.join(journal, LOCK_NAME);

    const database = yield* Effect.acquireRelease(
      Effect.try({
        catch: failure("relay-lock-open"),
        try: () => new DatabaseSync(file),
      }),
      (opened) =>
        Effect.sync(() => {
          if (opened.isTransaction) {
            opened.exec("COMMIT");
          }

          opened.close();
        })
    );

    yield* Effect.try({
      catch: failure("relay-already-running"),
      try: () => {
        database.exec("PRAGMA busy_timeout=0");
        database.exec("BEGIN EXCLUSIVE");
      },
    });
  }
);
