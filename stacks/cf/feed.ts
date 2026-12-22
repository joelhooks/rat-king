import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { refuse, textDigest } from "@rat-king/alchemy-nest/plan-tools";
import {
  Cell,
  cellKey,
  fauxCell,
  pairing,
  partKey,
  pendingKey,
  Snapshot,
  standbyFaults,
} from "@rat-king/mailbox/replica";
import {
  Cause,
  Clock,
  Config,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Semaphore,
  Stdio,
  Stream,
} from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { isPlatformError } from "effect/PlatformError";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { joinEvent, windowCuts } from "./events.ts";
import type { Change, Cut } from "./events.ts";
import { exportCell } from "./export.ts";
import { CellFault, fault, openHolds, stateFault } from "./holds.ts";
import { externalFile } from "./inputs.ts";

export const Inventory = Schema.NonEmptyArray(
  Schema.Struct({
    ...Cell.fields,
    scope: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9:_-]+$/u)),
  })
);

type Entry = (typeof Inventory.Type)[number];

interface Image {
  readonly file: string;
  readonly watermark: string;
}

const Retired = Schema.fromJsonString(
  Schema.Struct({
    retired_below: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  })
);

const headFile = (cell: Entry) => textDigest(cellKey(cell));

const epochOf = (watermark: string) => watermark.slice(0, 16);

const rendered = (
  cell: Entry,
  watermark: string,
  file: string,
  base: Parameters<typeof exportCell>[3],
  refused: typeof fault
) =>
  Effect.try({
    catch: (cause) =>
      refused(
        Schema.is(CellFault)(cause) ? cause.reason : "Invalid cell export"
      ),
    try: () => exportCell(cell, watermark, file, base),
  });

const envelope = (
  cell: Entry,
  { body, head }: ReturnType<typeof exportCell>,
  previous: string | null,
  replacement: boolean,
  sampled: number
) =>
  cell.binding === "MAILBOX" && previous === null
    ? { content: body, key: `cold/${cell.name}` }
    : {
        content: JSON.stringify({ body, digest: head.digest, sampled }),
        key: pendingKey({
          ...cell,
          previous: replacement ? null : previous,
          watermark: head.watermark,
        }),
      };

export const runFeed = (
  after: (phase: string) => Effect.Effect<void> = () => Effect.void,
  delay: Duration.Input = "1 minute"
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

    const holds = yield* openHolds(root, delay);

    const command = <E>(args: string[], failed: () => E) =>
      Effect.gen(function* copy() {
        const status = yield* spawner.exitCode(
          ChildProcess.make("rclone", ["--config", "/dev/null", ...args], {
            stderr: "inherit",
            stdout: "ignore",
          })
        );

        if (status !== 0) {
          return yield* Effect.fail(failed());
        }

        return yield* Effect.void;
      });

    const fetch = (args: string[]) =>
      command(args, () => fault("Source copy failed"));

    const store = (args: string[]) =>
      command(args, () => refuse("Object transfer failed"));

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
      ).pipe(Effect.mapError(() => fault("Cell decode failed")));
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
      path.join(root, textDigest(`${cellKey(cell)}:${cell.scope}`));

    const publish = Effect.fn("Replica.publish")(function* publish(
      cell: Entry,
      remote: string | null,
      ready?: ReturnType<typeof exportCell>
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
          return yield* stateFault("Unreconciled published head");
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
      ).pipe(Effect.mapError(() => stateFault("Unreadable outbox")));

      if (replacement && !approved) {
        return yield* refuse("Outbox requires discard approval");
      }

      if (
        (old !== previous && old !== watermark) ||
        (remote !== previous && remote !== watermark)
      ) {
        return yield* stateFault("Divergent outbox");
      }

      const file = path.join(cache, watermark);

      const base =
        previous === null
          ? undefined
          : { file: path.join(cache, previous), watermark: previous };

      const cut =
        ready ??
        (yield* rendered(
          cell,
          watermark,
          file,
          replacement ? undefined : base,
          stateFault
        ));

      const { content, key } = envelope(
        cell,
        cut,
        previous,
        replacement,
        sampled
      );

      const snapshot = yield* fs.makeTempFileScoped({ directory: root });
      yield* fs.writeFileString(snapshot, content, { mode: 0o600 });
      yield* commit(pointer, watermark);
      yield* after("pointer");

      if (remote !== watermark) {
        for (const { body, digest } of cut.parts) {
          const part = yield* fs.makeTempFileScoped({ directory: root });
          yield* fs.writeFileString(part, body, { mode: 0o600 });
          yield* store([
            "copyto",
            part,
            `${target}/${partKey({ ...cell, watermark }, digest)}`,
            "--ignore-times",
          ]);
          yield* after("part");
        }

        yield* store([
          "copyto",
          snapshot,
          `${target}/${key}`,
          "--ignore-times",
        ]);
        yield* after("object");
        yield* store([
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
        bytes: [cut.body, ...cut.parts.map(({ body }) => body)].reduce(
          (total, text) => total + new TextEncoder().encode(text).length,
          0
        ),
        elapsedMs: (yield* Clock.currentTimeMillis) - sampled,
      });
    });

    let seen = 0;
    let alarmed = "";

    const watch = Effect.fn("Replica.watchStandby")(function* watch(
      text: string,
      now: number
    ) {
      const { faults, pass } = standbyFaults(text, now);
      const next = faults.join(", ");

      if (next !== alarmed) {
        alarmed = next;
        yield* next === ""
          ? Effect.log("REPLICA_STANDBY_RECOVERED")
          : Effect.logError("REPLICA_STANDBY_FAULT", { faults, ...pass });
      }
    });

    const paired = Effect.fn("Replica.paired")(function* paired() {
      const file = yield* fs.makeTempFileScoped({ directory: root });
      yield* command(["copyto", `${target}/contract`, file], () =>
        refuse("Standby contract unavailable")
      );

      const text = yield* fs.readFileString(file);
      const now = yield* Clock.currentTimeMillis;
      const verdict = pairing(text, now);

      if (verdict === "stale") {
        return yield* refuse("Standby contract is stale");
      }

      if (verdict === "differs") {
        return yield* refuse("Standby contract differs from this relay");
      }

      seen = now;

      return yield* watch(text, now);
    }, Effect.scoped);

    yield* paired();
    const heads = yield* fs.makeTempDirectoryScoped({ directory: root });
    yield* store(["copy", target, heads, "--include", "/heads/*"]);

    const isolate = <R>(
      cell: Entry,
      sampled: number,
      watermark: string | null,
      work: Effect.Effect<
        void,
        CellFault | ReturnType<typeof refuse> | PlatformError,
        R
      >
    ) =>
      work.pipe(
        Effect.catchTag(
          "CellFault",
          Effect.fnUntraced(function* contain(problem) {
            if (reseed) {
              return yield* refuse(problem.reason);
            }

            return yield* holds.hold(cell.scope, problem, {
              sampled,
              watermark,
            });
          })
        )
      );

    for (const cell of inventory) {
      yield* isolate(
        cell,
        yield* Clock.currentTimeMillis,
        null,
        Effect.gen(function* recover() {
          const head = path.join(heads, "heads", headFile(cell));

          const remote = (yield* fs.exists(head))
            ? yield* Schema.decodeEffect(Snapshot.fields.watermark)(
                yield* fs.readFileString(head)
              ).pipe(
                Effect.mapError(() => stateFault("Unreadable published head"))
              )
            : null;

          yield* publish(cell, remote);
        })
      );
    }

    const bench = yield* Semaphore.make(1);

    const sound = Effect.fn("Replica.sound")(
      function* sound() {
        yield* command(["lsf", "source:faux-cells", "--max-depth", "1"], () =>
          refuse("Source store unavailable")
        );
        const file = path.join(root, "probe");
        const handle = yield* fs.open(file, { flag: "w", mode: 0o600 });
        yield* handle.writeAll(
          yield* SecureRandom.SecureRandom.use((random) =>
            random.randomBytes(1_048_576)
          ).pipe(Effect.provide(SecureRandom.layerWebCrypto))
        );
        yield* handle.sync;
        yield* fs.remove(file);
      },
      Effect.scoped,
      (check) => bench.withPermit(check)
    );

    const image = Effect.fn("Replica.image")(
      function* image(source: string) {
        const dir = yield* fs.makeTempDirectoryScoped({ directory: root });
        const ltx = path.join(dir, "ltx");
        const file = path.join(dir, "seed.sqlite");
        yield* fetch(["copy", source, ltx]);
        const watermark = yield* decode([ltx, file]);
        let bytes = 0;

        for (const entry of yield* fs.readDirectory(ltx, { recursive: true })) {
          if (entry.endsWith(".ltx")) {
            bytes += Number((yield* fs.stat(path.join(ltx, entry))).size);
          }
        }

        return { bytes, file, watermark };
      },
      Effect.tapErrorTag("CellFault", sound)
    );

    const extend = Effect.fn("Replica.extend")(function* extend(
      source: string,
      cut: Cut,
      base: Image
    ) {
      const dir = yield* fs.makeTempDirectoryScoped({ directory: root });
      const ltx = path.join(dir, cut.name);
      const file = path.join(dir, "next.sqlite");
      yield* fetch(["copyto", `${source}/e${cut.epoch}/0000/${cut.name}`, ltx]);

      const watermark = yield* decode([
        ltx,
        file,
        base.file,
        base.watermark,
        cut.epoch,
      ]);

      if (watermark !== cut.watermark) {
        return yield* fault("Tail mismatch");
      }

      return { bytes: Number((yield* fs.stat(ltx)).size), file, watermark };
    });

    const retired = Effect.fn("Replica.retired")(function* retired(
      source: string,
      epoch: bigint
    ) {
      const file = yield* fs.makeTempFileScoped({ directory: root });

      const mark = yield* fetch([
        "copyto",
        `${source}/retired.json`,
        file,
      ]).pipe(
        Effect.andThen(fs.readFileString(file)),
        Effect.map(Schema.decodeOption(Retired)),
        Effect.catchTag("CellFault", () => Effect.succeed(Option.none()))
      );

      return Option.isSome(mark) && epoch < BigInt(mark.value.retired_below);
    });

    const follow = Effect.fn("Replica.follow")(function* follow(
      cell: Entry,
      base: Image | undefined,
      reach: string | null,
      cuts?: readonly Change[]
    ) {
      const source = `source:faux-cells/cells/${cell.scope}/ltx`;
      const spent = { ltxBytes: 0, transactions: 0 };
      let latest = base;
      let rewritten = false;
      let removed = -1n;

      const whole = Effect.fn("Replica.whole")(function* whole(
        least: string | null
      ) {
        const next = yield* image(source);

        if (least !== null && next.watermark < least) {
          return yield* fault("Rebuilt image is behind its event");
        }

        return next;
      });

      const advance = Effect.fn("Replica.replaceImage")(function* advance(
        next: Image & { readonly bytes: number }
      ) {
        if (latest !== undefined && latest !== base) {
          yield* fs.remove(latest.file);
        }

        latest = next;
        spent.ltxBytes += next.bytes;
      });

      for (const cut of cuts ?? []) {
        if (cut.removed) {
          const epoch = BigInt(cut.epoch);
          removed = epoch > removed ? epoch : removed;
          continue;
        }

        if (latest === undefined) {
          return yield* fault("Missing seed");
        }

        if (cut.watermark <= latest.watermark) {
          rewritten ||= cut.rewrite;
          continue;
        }

        const rebuild = (event: string) =>
          Effect.log(event, {
            binding: cell.binding,
            watermark: cut.watermark,
          }).pipe(Effect.andThen(whole(cut.watermark)));

        yield* advance(
          yield* epochOf(cut.watermark) === epochOf(latest.watermark)
            ? extend(source, cut, latest).pipe(
                Effect.catchTag("CellFault", () => rebuild("REPLICA_REBUILD"))
              )
            : rebuild("REPLICA_EPOCH")
        );
        spent.transactions += 1;
      }

      if (removed >= 0n && latest !== undefined && !rewritten) {
        rewritten = !(yield* retired(source, removed));
      }

      if (cuts === undefined || rewritten) {
        yield* advance(
          yield* whole(cuts === undefined ? reach : (latest?.watermark ?? null))
        );
      }

      return { latest, spent };
    });

    const relay = (
      cell: Entry,
      sampled: number,
      reach: string | null,
      cuts?: readonly Change[]
    ) =>
      Effect.scoped(
        Effect.gen(function* relayCell() {
          const cache = location(cell);
          yield* fs.makeDirectory(cache, { mode: 0o700, recursive: true });
          const pointer = path.join(cache, "head");

          const prior = (yield* fs.exists(pointer))
            ? yield* fs.readFileString(pointer)
            : null;

          if (reseed && prior === null) {
            return yield* refuse("Reseed requires a published baseline");
          }

          const base =
            prior === null
              ? undefined
              : { file: path.join(cache, prior), watermark: prior };

          const { latest, spent } = yield* follow(cell, base, reach, cuts);

          if (latest === undefined || latest === base) {
            return yield* Effect.void;
          }

          const { file, watermark: mark } = latest;

          if (prior !== null && mark <= prior) {
            if (reseed) {
              return yield* refuse(
                "Advance the fenced source before reseeding"
              );
            }

            if (mark < prior) {
              return yield* fault("Source is behind its published head");
            }

            const { same } = yield* rendered(cell, mark, file, base, fault);

            return yield* same
              ? Effect.void
              : fault("Source rewrote its published head");
          }

          yield* Effect.log("REPLICA_IMAGE", {
            binding: cell.binding,
            imageBytes: Number((yield* fs.stat(file)).size),
            ...spent,
          });

          const ready = yield* rendered(
            cell,
            mark,
            file,
            reseed ? undefined : base,
            fault
          );

          if (
            (yield* Clock.currentTimeMillis) - seen >=
            Duration.toMillis(delay)
          ) {
            yield* paired();
          }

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

          return yield* publish(cell, prior, ready);
        })
      );

    const turn = yield* Semaphore.make(1);

    const retry = Effect.fn("Replica.retry")(
      function* retry() {
        yield* paired();

        const due = holds
          .due(yield* Clock.currentTimeMillis)
          .flatMap(({ sampled, scope }) => {
            const cell = byScope.get(scope);

            return cell === undefined ? [] : [{ cell, sampled }];
          });

        for (const { cell, sampled } of due) {
          const reach = yield* holds.begin(cell.scope);

          yield* isolate(
            cell,
            sampled,
            reach,
            Effect.gen(function* rejoin() {
              yield* relay(cell, sampled, reach);
              let missed = yield* holds.release(cell.scope);

              while (missed.length > 0) {
                yield* relay(cell, sampled, null, missed);
                missed = yield* holds.release(cell.scope);
              }
            })
          );
        }
      },
      (pass) => turn.withPermit(pass)
    );

    if (reseed) {
      for (const cell of inventory) {
        const reach = holds.get(cell.scope)?.watermark ?? null;
        const sampled = yield* Clock.currentTimeMillis;
        yield* isolate(cell, sampled, reach, relay(cell, sampled, reach));
        yield* holds.clear(cell.scope);
      }

      return yield* Effect.void;
    }

    const settled = Effect.suspend(() =>
      holds.size() === 0 ? Effect.void : refuse("Cells are held")
    );

    if (process.argv[2] === "seed") {
      for (const cell of inventory) {
        if (holds.get(cell.scope) === undefined) {
          const sampled = yield* Clock.currentTimeMillis;
          yield* isolate(cell, sampled, null, relay(cell, sampled, null));
        }
      }

      yield* retry();

      return yield* settled;
    }

    if (process.argv[2] !== "tail") {
      return yield* refuse("Expected seed, reseed or tail");
    }

    const advance = Effect.fn("Replica.advance")(function* advance(
      lines: readonly string[]
    ) {
      const { tsNs, groups } = yield* Effect.try({
        catch: () => refuse("Invalid metadata event"),
        try: () => windowCuts(lines),
      });

      if (groups.size > 0) {
        yield* paired();
      }

      for (const [scope, { cuts, odd, sampled, watermark }] of groups) {
        const cell = byScope.get(scope);

        if (cell === undefined && !odd && watermark === null) {
          continue;
        }

        if (cell === undefined || odd) {
          yield* holds.hold(
            scope,
            fault(
              cell === undefined
                ? "Unmapped cell"
                : "Unrecognised source object"
            ),
            { sampled, watermark }
          );
        } else if (!(yield* holds.raise(scope, watermark, cuts))) {
          yield* isolate(
            cell,
            sampled,
            watermark,
            relay(cell, sampled, watermark, cuts)
          );
        }
      }

      yield* commit(path.join(root, "resume-ns"), tsNs);

      return yield* after("cursor");
    }, Effect.scoped);

    const stdio = yield* Stdio.Stdio;

    const consume = stdio.stdin.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapAccum(() => "", joinEvent, {
        onHalt: (held) => (held === "" ? [] : [held]),
      }),
      Stream.groupedWithin(256, "5 seconds"),
      Stream.runForEach(advance)
    );

    yield* consume.pipe(
      Effect.andThen(retry()),
      Effect.raceFirst(
        retry().pipe(Effect.andThen(Effect.sleep(delay)), Effect.forever)
      )
    );

    return yield* settled;
  });

const Refusal = Schema.Struct({
  _tag: Schema.Literal("HostError"),
  reason: Schema.String,
});

const refusal = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) {
    return "Interrupted";
  }

  const failure = Cause.squash(cause);

  if (Schema.is(Refusal)(failure)) {
    return failure.reason;
  }

  if (isPlatformError(failure)) {
    const { _tag, method, module } = failure.reason;

    return `${_tag} in ${module}.${method}`;
  }

  if (failure instanceof Config.ConfigError) {
    return "Missing or invalid environment";
  }

  return Schema.isSchemaError(failure)
    ? "Invalid configuration file"
    : "Unexpected failure";
};

export const reported = <A, E, R>(feed: Effect.Effect<A, E, R>) =>
  feed.pipe(
    Effect.onError((cause) =>
      Effect.logError("REPLICA_FEED_REFUSED", { reason: refusal(cause) })
    ),
    Effect.catchCause(() => Effect.fail(refuse("REPLICA_FEED_FAILED")))
  );

if (import.meta.main) {
  NodeRuntime.runMain(
    runFeed().pipe(Effect.scoped, Effect.provide(NodeServices.layer), reported)
  );
}
