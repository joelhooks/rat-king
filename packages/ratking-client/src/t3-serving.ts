import {
  Clock,
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";

import { writePrivateJson } from "./directory.ts";
import { provisionLabel } from "./name.ts";

const Marker = Schema.fromJsonString(
  Schema.Struct({
    at: Schema.Int,
    name: Schema.NonEmptyString,
    thread: Schema.NonEmptyString,
  })
);

const fileName = (name: string) => `${provisionLabel(name)}.json`;

export const askGuidance = Effect.fn("T3.askGuidance")(function* askGuidance(
  name: string,
  thread?: string
) {
  if (thread === undefined || thread === "") {
    return yield* Effect.void;
  }

  return yield* Effect.gen(function* readMarker() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* Config.NonEmptyString("HOME");

    const file = path.join(
      home,
      ".local/state/ratking-t3-relay/serving",
      fileName(name)
    );

    const marker = yield* Schema.decodeEffect(Marker)(
      yield* fs.readFileString(file)
    );

    const age = (yield* Clock.currentTimeMillis) - marker.at;

    return marker.name === name &&
      marker.thread === thread &&
      age >= 0 &&
      age < 120_000
      ? "A normal reply starts a new turn here. When nothing else is left to do, end your turn; don't wait or poll."
      : undefined;
  }).pipe(Effect.option, Effect.map(Option.getOrUndefined));
});

export const servingFolder = Effect.fn("T3.servingFolder")(
  function* servingFolder(state: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = path.join(state, "serving");
    let warned = false;

    const warn = Effect.suspend(() => {
      if (warned) {
        return Effect.void;
      }

      warned = true;

      return Effect.logWarning(
        "T3 relay could not update wake guidance; mail delivery continues"
      );
    });

    const seat = (name: string, thread: string) => {
      const file = path.join(folder, fileName(name));
      let last: number | undefined;

      const clear = fs.remove(file, { force: true }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            last = undefined;
          })
        ),
        Effect.matchEffect({
          onFailure: () => warn,
          onSuccess: () => Effect.void,
        })
      );

      const refresh = Effect.gen(function* refresh() {
        const at = yield* Clock.currentTimeMillis;

        if (last !== undefined && at >= last && at - last < 30_000) {
          return;
        }

        yield* writePrivateJson(
          file,
          JSON.stringify({ at, name, thread })
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path)
        );
        last = at;
      }).pipe(
        Effect.matchEffect({
          onFailure: () => warn,
          onSuccess: () => Effect.void,
        })
      );

      return { clear, refresh };
    };

    return {
      reset: fs.remove(folder, { force: true, recursive: true }).pipe(
        Effect.matchEffect({
          onFailure: () => warn,
          onSuccess: () => Effect.void,
        })
      ),
      seat,
    };
  }
);
