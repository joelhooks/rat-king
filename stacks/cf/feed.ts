import { NodeRuntime, NodeServices } from "@effect/platform-node";
import {
  Clock,
  Config,
  Effect,
  FileSystem,
  Path,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { Cell, fauxCell, Snapshot } from "../../apps/mailbox/src/replica.ts";
import { refuse, textDigest } from "../../packages/alchemy-nest/src/files.ts";
import { windowCuts } from "./events.ts";
import type { Cut } from "./events.ts";
import { exportCell } from "./export.ts";
import { externalFile } from "./inputs.ts";

const Inventory = Schema.NonEmptyArray(
  Schema.Struct({
    ...Cell.fields,
    scope: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9:_-]+$/u)),
  })
);

type Entry = (typeof Inventory.Type)[number];

const program = Effect.gen(function* feed() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const inventory = yield* Schema.decodeEffect(
    Schema.fromJsonString(Inventory)
  )(
    yield* fs.readFileString(
      yield* externalFile(yield* Config.String("REPLICA_INVENTORY"))
    )
  );

  const byScope = new Map(inventory.map((cell) => [cell.scope, cell]));

  if (
    (yield* Config.String("REPLICA_FEED_APPROVED")) !== "true" ||
    !inventory.every(fauxCell) ||
    byScope.size !== inventory.length ||
    new Set(inventory.map((cell) => `${cell.binding}/${cell.name}`)).size !==
      inventory.length
  ) {
    return yield* refuse("Feed requires isolated faux cells and approval");
  }

  const root = yield* externalFile(yield* Config.String("REPLICA_SCRATCH"));

  const command = (args: string[]) =>
    Effect.gen(function* copy() {
      const status = yield* spawner.exitCode(
        ChildProcess.make("rclone", ["--config", "/dev/null", ...args], {
          stderr: "ignore",
          stdout: "ignore",
        })
      );

      if (status !== 0) {
        return yield* refuse("Object transfer failed");
      }

      return yield* Effect.void;
    });

  const commit = Effect.fn("Replica.commit")(function* commit(
    file: string,
    value: string
  ) {
    const tmp = yield* fs.makeTempFileScoped({ directory: root });
    yield* fs.writeFileString(tmp, value, { mode: 0o600 });
    yield* fs.rename(tmp, file);
  });

  const decode = Effect.fn("Replica.decode")(function* decode(args: string[]) {
    const output = yield* spawner.string(
      ChildProcess.make("replica-restore", args, { stderr: "ignore" })
    );

    return yield* Schema.decodeEffect(Snapshot.fields.watermark)(output.trim());
  });

  const relay = (cell: Entry, sampled: number, cuts?: readonly Cut[]) =>
    Effect.scoped(
      Effect.gen(function* relayCell() {
        const cache = path.join(root, textDigest(JSON.stringify(cell)));
        yield* fs.makeDirectory(cache, { mode: 0o700, recursive: true });
        const pointer = path.join(cache, "head");

        const prior = (yield* fs.exists(pointer))
          ? yield* Schema.decodeEffect(Snapshot.fields.watermark)(
              yield* fs.readFileString(pointer)
            )
          : null;

        if (cuts === undefined && prior !== null) {
          return yield* Effect.void;
        }

        const dir = yield* fs.makeTempDirectoryScoped({ directory: root });
        const source = `source:faux-cells/cells/${cell.scope}/ltx`;

        const base =
          prior === null
            ? undefined
            : { file: path.join(cache, prior), watermark: prior };

        let latest = base;
        let transactions = 0;
        let ltxBytes = 0;

        if (cuts === undefined) {
          const ltx = path.join(dir, "ltx");
          const file = path.join(dir, "seed.sqlite");
          yield* command(["copy", source, ltx]);
          latest = { file, watermark: yield* decode([ltx, file]) };

          for (const entry of yield* fs.readDirectory(ltx, {
            recursive: true,
          })) {
            if (entry.endsWith(".ltx")) {
              ltxBytes += Number((yield* fs.stat(path.join(ltx, entry))).size);
            }
          }
        } else {
          for (const cut of cuts) {
            if (latest === undefined) {
              return yield* refuse("Missing seed");
            }

            if (cut.watermark <= latest.watermark) {
              continue;
            }

            const ltx = path.join(dir, cut.name);
            const next = path.join(dir, cut.watermark);
            yield* command([
              "copyto",
              `${source}/e${cut.epoch}/0000/${cut.name}`,
              ltx,
            ]);
            ltxBytes += Number((yield* fs.stat(ltx)).size);

            const watermark = yield* decode([
              ltx,
              next,
              latest.file,
              latest.watermark,
              cut.epoch,
            ]);

            if (watermark !== cut.watermark) {
              return yield* refuse("Tail mismatch");
            }

            if (latest !== base) {
              yield* fs.remove(latest.file);
            }

            latest = { file: next, watermark };
            transactions += 1;
          }
        }

        if (latest === undefined || latest === base) {
          return yield* Effect.void;
        }

        const { file, watermark: mark } = latest;

        yield* Effect.log("REPLICA_IMAGE", {
          binding: cell.binding,
          imageBytes: Number((yield* fs.stat(file)).size),
          ltxBytes,
          transactions,
        });

        const { body, head } = yield* Effect.try({
          catch: () => refuse("Invalid cell export"),
          try: () => exportCell(cell, mark, file, base),
        });

        const key =
          cell.binding === "MAILBOX" && base === undefined
            ? `cold/${cell.name}`
            : `pending/${mark}/${sampled}/${head.digest}`;

        const snapshot = path.join(dir, "cut.json");
        yield* fs.writeFileString(snapshot, body, { flag: "wx", mode: 0o600 });
        yield* command([
          "copyto",
          snapshot,
          `target:rat-king-replica-snapshots/${key}`,
          "--ignore-times",
        ]);
        yield* fs.rename(file, path.join(cache, mark));
        yield* commit(pointer, mark);

        if (base !== undefined) {
          yield* fs.remove(base.file);
        }

        return yield* Effect.log("REPLICA_PUBLISHED", {
          bytes: new TextEncoder().encode(body).length,
          elapsedMs: (yield* Clock.currentTimeMillis) - sampled,
          transactions,
        });
      })
    );

  if (process.argv[2] === "seed") {
    for (const cell of inventory) {
      yield* relay(cell, yield* Clock.currentTimeMillis);
    }

    return yield* Effect.void;
  }

  if (process.argv[2] !== "tail") {
    return yield* refuse("Expected seed or tail");
  }

  const stdio = yield* Stdio.Stdio;

  return yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.groupedWithin(256, "5 seconds"),
    Stream.runForEach((lines) =>
      Effect.scoped(
        Effect.gen(function* advance() {
          const { tsNs, groups } = yield* Effect.try({
            catch: () => refuse("Invalid metadata event"),
            try: () => windowCuts(lines),
          });

          for (const [scope, { sampled, cuts }] of groups) {
            const cell = byScope.get(scope);

            if (cell === undefined) {
              return yield* refuse("Unmapped cell");
            }

            yield* relay(cell, sampled, cuts);
          }

          return yield* commit(path.join(root, "resume-ns"), tsNs);
        })
      )
    )
  );
});

NodeRuntime.runMain(
  program.pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.catchCause(() => Effect.fail(refuse("REPLICA_FEED_FAILED")))
  )
);
