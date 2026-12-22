import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { refuse, textDigest } from "@rat-king/alchemy-nest/plan-tools";
import {
  Cell,
  cellKey,
  fauxCell,
  pendingKey,
  Snapshot,
} from "@rat-king/mailbox/replica";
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

import { joinEvent, windowCuts } from "./events.ts";
import type { Cut } from "./events.ts";
import { exportCell } from "./export.ts";
import { externalFile } from "./inputs.ts";

export const Inventory = Schema.NonEmptyArray(
  Schema.Struct({
    ...Cell.fields,
    binding: Schema.Literals(["MAILBOX", "AGENT", "DESK", "AUTH_TOKENS"]),
    scope: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9:_-]+$/u)),
  })
);

type Entry = (typeof Inventory.Type)[number];

const headFile = (cell: Entry) => textDigest(cellKey(cell));

export const runFeed = (
  after: (phase: string) => Effect.Effect<void> = () => Effect.void
) =>
  Effect.gen(function* feed() {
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

    const reseed = process.argv[2] === "reseed";

    const approved =
      (yield* Config.String("REPLICA_DISCARD_APPROVED").pipe(
        Config.withDefault("false")
      )) === "true";

    if (reseed && !approved) {
      return yield* refuse("Discard approval required");
    }

    const root = yield* externalFile(yield* Config.String("REPLICA_SCRATCH"));

    const command = (args: string[]) =>
      Effect.gen(function* copy() {
        const status = yield* spawner.exitCode(
          ChildProcess.make("rclone", ["--config", "/dev/null", ...args], {
            stderr: "inherit",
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

    const decode = Effect.fn("Replica.decode")(function* decode(
      args: string[]
    ) {
      const output = yield* spawner.string(
        ChildProcess.make("replica-restore", args, { stderr: "inherit" })
      );

      return yield* Schema.decodeEffect(Snapshot.fields.watermark)(
        output.trim()
      );
    });

    const target = "target:rat-king-replica-snapshots";

    const Journal = Schema.fromJsonString(
      Schema.Struct({
        previous: Snapshot.fields.previous,
        reseed: Schema.optional(Schema.Boolean),
        sampled: Schema.Int,
        watermark: Snapshot.fields.watermark,
      })
    );

    const location = (cell: Entry) =>
      path.join(root, textDigest(JSON.stringify(cell)));

    const publish = Effect.fn("Replica.publish")(function* publish(
      cell: Entry,
      remote: string | null
    ) {
      const cache = location(cell);
      const journal = path.join(cache, "outbox");
      const pointer = path.join(cache, "head");

      const old = (yield* fs.exists(pointer))
        ? yield* fs.readFileString(pointer)
        : null;

      if (!(yield* fs.exists(journal))) {
        if (
          old !== remote ||
          (old !== null && !(yield* fs.exists(path.join(cache, old))))
        ) {
          return yield* refuse("Unreconciled published head");
        }

        return yield* Effect.void;
      }

      const {
        previous,
        watermark,
        sampled,
        reseed: replacement = false,
      } = yield* Schema.decodeEffect(Journal)(
        yield* fs.readFileString(journal)
      );

      if (replacement && !approved) {
        return yield* refuse("Outbox requires discard approval");
      }

      if (
        (old !== previous && old !== watermark) ||
        (remote !== previous && remote !== watermark)
      ) {
        return yield* refuse("Divergent outbox");
      }

      const file = path.join(cache, watermark);

      const base =
        previous === null
          ? undefined
          : { file: path.join(cache, previous), watermark: previous };

      const { body, head } = yield* Effect.try({
        catch: () => refuse("Invalid cell export"),
        try: () =>
          exportCell(cell, watermark, file, replacement ? undefined : base),
      });

      const cold = cell.binding === "MAILBOX" && previous === null;

      const key = cold
        ? `cold/${cell.name}`
        : pendingKey({
            ...cell,
            previous: replacement ? null : previous,
            watermark,
          });

      const snapshot = yield* fs.makeTempFileScoped({ directory: root });
      yield* fs.writeFileString(
        snapshot,
        cold ? body : JSON.stringify({ body, digest: head.digest, sampled }),
        { mode: 0o600 }
      );
      yield* commit(pointer, watermark);
      yield* after("pointer");

      if (remote !== watermark) {
        yield* command([
          "copyto",
          snapshot,
          `${target}/${key}`,
          "--ignore-times",
        ]);
        yield* after("object");
        yield* command([
          "copyto",
          pointer,
          `${target}/heads/${headFile(cell)}`,
          "--ignore-times",
        ]);
      }

      yield* after("published");
      yield* fs.remove(journal);
      yield* after("cleanup");

      if (base !== undefined) {
        yield* fs.remove(base.file);
      }

      return yield* Effect.log("REPLICA_PUBLISHED", {
        bytes: new TextEncoder().encode(body).length,
        elapsedMs: (yield* Clock.currentTimeMillis) - sampled,
      });
    });

    const heads = yield* fs.makeTempDirectoryScoped({ directory: root });
    yield* command(["copy", target, heads, "--include", "/heads/*"]);

    for (const cell of inventory) {
      const head = path.join(heads, "heads", headFile(cell));

      const remote = (yield* fs.exists(head))
        ? yield* Schema.decodeEffect(Snapshot.fields.watermark)(
            yield* fs.readFileString(head)
          )
        : null;

      yield* publish(cell, remote);
    }

    const image = Effect.fn("Replica.image")(function* image(source: string) {
      const dir = yield* fs.makeTempDirectoryScoped({ directory: root });
      const ltx = path.join(dir, "ltx");
      const file = path.join(dir, "seed.sqlite");
      yield* command(["copy", source, ltx]);
      const watermark = yield* decode([ltx, file]);
      let bytes = 0;

      for (const entry of yield* fs.readDirectory(ltx, { recursive: true })) {
        if (entry.endsWith(".ltx")) {
          bytes += Number((yield* fs.stat(path.join(ltx, entry))).size);
        }
      }

      return { bytes, file, watermark };
    });

    const extend = Effect.fn("Replica.extend")(function* extend(
      source: string,
      cut: Cut,
      base: { readonly file: string; readonly watermark: string }
    ) {
      const dir = yield* fs.makeTempDirectoryScoped({ directory: root });
      const ltx = path.join(dir, cut.name);
      const file = path.join(dir, "next.sqlite");
      yield* command([
        "copyto",
        `${source}/e${cut.epoch}/0000/${cut.name}`,
        ltx,
      ]);

      const watermark = yield* decode([
        ltx,
        file,
        base.file,
        base.watermark,
        cut.epoch,
      ]);

      if (watermark !== cut.watermark) {
        return yield* refuse("Tail mismatch");
      }

      return { bytes: Number((yield* fs.stat(ltx)).size), file, watermark };
    });

    const relay = (cell: Entry, sampled: number, cuts?: readonly Cut[]) =>
      Effect.scoped(
        Effect.gen(function* relayCell() {
          const cache = location(cell);
          yield* fs.makeDirectory(cache, { mode: 0o700, recursive: true });
          const pointer = path.join(cache, "head");

          const prior = (yield* fs.exists(pointer))
            ? yield* Schema.decodeEffect(Snapshot.fields.watermark)(
                yield* fs.readFileString(pointer)
              )
            : null;

          if (reseed && prior === null) {
            return yield* refuse("Reseed requires a published baseline");
          }

          if (!reseed && cuts === undefined && prior !== null) {
            return yield* Effect.void;
          }

          const source = `source:faux-cells/cells/${cell.scope}/ltx`;

          const base =
            prior === null
              ? undefined
              : { file: path.join(cache, prior), watermark: prior };

          let latest = base;
          let transactions = 0;
          let ltxBytes = 0;

          if (cuts === undefined) {
            const seed = yield* image(source);
            latest = seed;
            ltxBytes = seed.bytes;
          } else {
            for (const cut of cuts) {
              if (latest === undefined) {
                return yield* refuse("Missing seed");
              }

              if (cut.watermark <= latest.watermark) {
                continue;
              }

              const next = yield* extend(source, cut, latest).pipe(
                Effect.catch(() =>
                  Effect.logWarning("REPLICA_REBUILD", {
                    binding: cell.binding,
                    watermark: cut.watermark,
                  }).pipe(Effect.andThen(image(source)))
                )
              );

              if (next.watermark < cut.watermark) {
                return yield* refuse("Rebuilt image is behind its event");
              }

              if (latest !== base) {
                yield* fs.remove(latest.file);
              }

              latest = next;
              ltxBytes += next.bytes;
              transactions += 1;
            }
          }

          if (latest === undefined || latest === base) {
            return yield* Effect.void;
          }

          const { file, watermark: mark } = latest;

          if (prior !== null && mark <= prior) {
            return yield* refuse("Advance the fenced source before reseeding");
          }

          yield* Effect.log("REPLICA_IMAGE", {
            binding: cell.binding,
            imageBytes: Number((yield* fs.stat(file)).size),
            ltxBytes,
            transactions,
          });

          yield* fs.rename(file, path.join(cache, mark));
          yield* after("image");
          yield* commit(
            path.join(cache, "outbox"),
            JSON.stringify({
              previous: prior,
              reseed,
              sampled,
              watermark: mark,
            })
          );

          yield* after("journal");

          return yield* publish(cell, prior);
        })
      );

    if (process.argv[2] === "seed" || reseed) {
      for (const cell of inventory) {
        yield* relay(cell, yield* Clock.currentTimeMillis);
      }

      return yield* Effect.void;
    }

    if (process.argv[2] !== "tail") {
      return yield* refuse("Expected seed, reseed or tail");
    }

    const stdio = yield* Stdio.Stdio;

    return yield* stdio.stdin.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapAccum(() => "", joinEvent, {
        onHalt: (held) => (held === "" ? [] : [held]),
      }),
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

            yield* commit(path.join(root, "resume-ns"), tsNs);

            return yield* after("cursor");
          })
        )
      )
    );
  });

if (import.meta.main) {
  NodeRuntime.runMain(
    runFeed().pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.catchCause(() => Effect.fail(refuse("REPLICA_FEED_FAILED")))
    )
  );
}
