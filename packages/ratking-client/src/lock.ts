import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

export class LockBusy extends Schema.TaggedError<LockBusy>()("LockBusy", {
  reason: Schema.String,
}) {}

const staleAfterMillis = 30_000;

const refreshEvery = "5 seconds";

export const withLock = <A, E, R>(
  directory: string,
  name: string,
  effect: Effect.Effect<A, E, R>
) =>
  Effect.gen(function* lock() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lockPath = path.join(directory, `${name}.lock`);

    const busy = () => new LockBusy({ reason: `${name} lock is busy` });

    yield* fs
      .makeDirectory(directory, { mode: 0o700, recursive: true })
      .pipe(Effect.mapError(busy));

    const clearStale = Effect.gen(function* clearStale() {
      const info = yield* fs.stat(lockPath);
      const now = yield* Clock.currentTimeMillis;

      const modified = Option.match(info.mtime, {
        onNone: () => now,
        onSome: (date) => date.getTime(),
      });

      if (now - modified > staleAfterMillis) {
        yield* fs.remove(lockPath, { recursive: true });
      }
    }).pipe(Effect.ignore);

    const take = fs.makeDirectory(lockPath, { mode: 0o700 }).pipe(
      Effect.tapError(() => clearStale),
      Effect.retry(
        Schedule.spaced("50 millis").pipe(
          Schedule.upTo({ duration: "10 seconds" })
        )
      ),
      Effect.mapError(busy)
    );

    const refresh = Effect.gen(function* refresh() {
      const now = DateTime.toDate(yield* DateTime.now);

      yield* fs.utimes(lockPath, now, now);
    }).pipe(
      Effect.delay(refreshEvery),
      Effect.forever,
      Effect.mapError(
        () => new LockBusy({ reason: `${name} lock could not be refreshed` })
      )
    );

    return yield* Effect.acquireUseRelease(
      take,
      () => Effect.raceFirst(effect, refresh),
      () => fs.remove(lockPath, { recursive: true }).pipe(Effect.ignore)
    );
  });
