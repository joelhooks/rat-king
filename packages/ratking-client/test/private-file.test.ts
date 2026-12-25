import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Path,
  Schema,
  Scope,
} from "effect";
import { expect } from "vitest";

import { reapPrivateFiles, replacePrivateFile } from "../src/private-file.ts";

it.effect.prop(
  "an interrupted publisher can neither change its successor nor recreate its staging file",
  [Schema.String],
  ([suffix]) =>
    Effect.gen(function* lateWrite() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const file = path.join(directory, "reader.json");
      const scope = yield* Effect.scope;
      const text = JSON.stringify(suffix);

      for (const opened of [true, false]) {
        const ready = yield* Deferred.make<Effect.Effect<void>>();

        const delayed = FileSystem.FileSystem.of({
          ...fs,
          writeFileString: (temp, value, options) =>
            Effect.gen(function* hold() {
              const handle = opened
                ? yield* fs
                    .open(temp, { flag: "wx", mode: 0o600 })
                    .pipe(Effect.provideService(Scope.Scope, scope))
                : undefined;

              const late =
                handle === undefined
                  ? fs.writeFileString(temp, value, options).pipe(Effect.ignore)
                  : handle
                      .writeAll(new TextEncoder().encode(value))
                      .pipe(Effect.orDie);

              yield* Deferred.succeed(ready, late);

              return yield* Effect.never;
            }),
        });

        const first = yield* replacePrivateFile(
          delayed,
          path,
          file,
          `Minting${text}`
        ).pipe(Effect.forkScoped);

        const late = yield* Deferred.await(ready);

        yield* Fiber.interrupt(first);

        const next = `Retrying${text}`;

        const observed = FileSystem.FileSystem.of({
          ...fs,
          writeFileString: (candidate, value, options) =>
            late.pipe(
              Effect.andThen(fs.writeFileString(candidate, value, options)),
              Effect.andThen(late)
            ),
        });

        yield* replacePrivateFile(observed, path, file, next);
        expect(yield* fs.readFileString(file)).toBe(next);
        expect(yield* fs.readDirectory(directory)).toEqual(["reader.json"]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "failed publication cleans up and restart reaps only abandoned stages",
  [Schema.Boolean],
  ([alive]) =>
    Effect.gen(function* restart() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const file = path.join(directory, "reader.json");

      yield* fs.makeDirectory(file);
      yield* replacePrivateFile(fs, path, file, "unpublished").pipe(
        Effect.flip
      );
      expect(yield* fs.readDirectory(directory)).toEqual(["reader.json"]);

      const abandoned = yield* fs.makeTempDirectory({
        directory,
        prefix: ".publish-123-",
      });

      yield* fs.writeFileString(path.join(abandoned, "value"), "abandoned");
      yield* reapPrivateFiles(fs, path, directory, {
        alive: (pid) => pid !== 123 || alive,
        pid: 321,
      });
      expect(yield* fs.exists(file)).toBe(true);
      expect(yield* fs.exists(abandoned)).toBe(alive);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);
