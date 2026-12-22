import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Config, Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const first = "0000000000000001-0000000000000001.ltx";

const second = "0000000000000002-0000000000000002.ltx";

const subject = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });

  try {
    return db.prepare("SELECT jti FROM tokens").all();
  } finally {
    db.close();
  }
};

it.live.prop(
  "a full image follows the newest epoch in any listing order, skips epochs celld retired and refuses a bad or impossible mark",
  {
    order: Schema.Array(
      Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 1 }))
    ).check(Schema.isMaxLength(12)),
    retired: Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 1 })),
  },
  ({ order, retired }) =>
    Effect.gen(function* chains() {
      const bin = yield* Config.String("REPLICA_TEST_BIN").pipe(
        Config.withDefault("")
      );

      if (bin === "") {
        return yield* Effect.logWarning("REPLICA_TEST_BIN unset");
      }

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped();

      const run = (binary: string, args: string[]) =>
        spawner.string(
          ChildProcess.make(path.join(bin, binary), args, { stderr: "ignore" })
        );

      yield* run("fixture", [dir]);
      const root = path.join(dir, "chain");
      const seed = path.join(dir, "ltx/e1/0000", first);
      const all = Array.from({ length: 12 }, (_, index) => index + 1);

      for (const epoch of new Set([...order, ...all.toReversed()])) {
        const level = path.join(root, `e${epoch}`, "0000");
        yield* fs.makeDirectory(level, { recursive: true });
        yield* fs.copyFile(seed, path.join(level, first));

        if (epoch < retired) {
          yield* fs.remove(path.join(level, first));
          yield* fs.writeFileString(path.join(level, second), "retired");
        }
      }

      yield* fs.copyFile(
        path.join(dir, second),
        path.join(root, "e12/0000", second)
      );
      const mark = path.join(root, "retired.json");
      const out = path.join(dir, "image.sqlite");
      yield* fs.writeFileString(mark, `{"retired_below":${retired}}`);
      expect((yield* run("restore", [root, out])).trim()).toBe(
        "000000000000000c:0000000000000002"
      );
      expect(subject(out)).toEqual([{ jti: "after" }]);

      for (const body of [
        '{"retired_below":13}',
        `{"retired":${retired}}`,
        '{"retired_below":-1}',
        "",
      ]) {
        yield* fs.writeFileString(mark, body);
        const refused = path.join(dir, "refused.sqlite");
        expect(yield* run("restore", [root, refused])).toBe("");
        expect(yield* fs.exists(refused)).toBe(false);
      }

      return yield* Effect.void;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 }, timeout: 60_000 }
);
