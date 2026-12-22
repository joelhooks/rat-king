import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { cellKey, pendingKey } from "../../apps/mailbox/src/replica.ts";
import { textDigest } from "../../packages/alchemy-nest/src/files.ts";
import { harness, mark, object, standin } from "./standin.ts";

const good = {
  binding: "AUTH_TOKENS",
  name: "did:web:cfpreview-good.test.invalid",
  scope: "AuthTokens:good",
} as const;

const bad = {
  binding: "AUTH_TOKENS",
  name: "did:web:cfpreview-bad.test.invalid",
  scope: "AuthTokens:bad",
} as const;

type Cell = typeof good | typeof bad;

const event = (cell: Cell, n: number, stamp: number, epoch = 1) =>
  JSON.stringify({
    directory: `/buckets/faux-cells/cells/${cell.scope}/ltx/e${epoch}/0000`,
    eventNotification: { newEntry: { name: object(n) } },
    tsNs: String(1_800_000_000_000_000_000n + BigInt(stamp)),
  });

const Held = Schema.fromJsonString(
  Schema.Struct({
    reason: Schema.String,
    scope: Schema.String,
    watermark: Schema.NullOr(Schema.String),
  })
);

const relay = Effect.gen(function* relayFixture() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dir = yield* fs.makeTempDirectoryScoped();
  const root = path.join(dir, "scratch");
  const target = path.join(root, "target:rat-king-replica-snapshots");
  const inventory = path.join(dir, "inventory");
  yield* fs.makeDirectory(target, { recursive: true });

  const install = (binary: string) =>
    fs.writeFileString(path.join(dir, binary), standin, { mode: 0o700 });

  yield* install("rclone");
  yield* install("replica-restore");

  const ltx = (cell: Cell) =>
    path.join(root, `source:faux-cells/cells/${cell.scope}/ltx`);

  const chain = Effect.fn("test.chain")(function* chain(
    cell: Cell,
    state: { mark: number; epoch?: number; fault?: string }
  ) {
    yield* fs.makeDirectory(ltx(cell), { recursive: true });
    yield* fs.writeFileString(
      path.join(ltx(cell), "state.json"),
      JSON.stringify(state)
    );
  });

  const cut = Effect.fn("test.cut")(function* cut(
    cell: Cell,
    n: number,
    fault?: string,
    epoch = 1
  ) {
    const level = path.join(ltx(cell), `e${epoch}/0000`);
    yield* fs.makeDirectory(level, { recursive: true });
    yield* fs.writeFileString(
      path.join(level, object(n)),
      JSON.stringify({ fault })
    );
  });

  const run = (
    mode: "reseed" | "seed" | "tail",
    lines: readonly string[] = [],
    env: Record<string, string> = {},
    during: Effect.Effect<void> = Effect.void
  ) =>
    spawner.exitCode(
      ChildProcess.make(
        process.execPath,
        ["--input-type=module", "-e", harness, "feed", mode],
        {
          cwd: import.meta.dirname,
          env: {
            PATH: `${dir}:${process.env.PATH}`,
            REPLICA_FEED_APPROVED: "true",
            REPLICA_INVENTORY: inventory,
            REPLICA_SCRATCH: root,
            ...env,
          },
          stderr: "ignore",
          stdin: Stream.fromIterable(lines).pipe(
            Stream.map((line) => new TextEncoder().encode(`${line}\n`)),
            Stream.concat(Stream.fromEffect(during).pipe(Stream.drain))
          ),
          stdout: "ignore",
        }
      )
    );

  const cache = (cell: Cell) =>
    path.join(root, textDigest(JSON.stringify(cell)));

  return {
    cache,
    chain,
    cursor: fs
      .readFileString(path.join(root, "resume-ns"))
      .pipe(Effect.orElseSucceed(() => "")),
    cut,
    fs,
    head: (cell: Cell) => path.join(target, "heads", textDigest(cellKey(cell))),
    held: Effect.gen(function* heldCells() {
      const files = path.join(root, "held");
      const held = [];

      for (const name of yield* fs.readDirectory(files)) {
        held.push(
          yield* Schema.decodeEffect(Held)(
            yield* fs.readFileString(path.join(files, name))
          )
        );
      }

      return held;
    }).pipe(Effect.orDie),
    install,
    inventory: (...cells: readonly Cell[]) =>
      fs.writeFileString(inventory, JSON.stringify(cells)),
    lose: (cell: Cell) => fs.remove(ltx(cell), { recursive: true }),
    path,
    published: (cell: Cell, from: number | null, to: number) =>
      fs.exists(
        path.join(
          target,
          pendingKey({
            ...cell,
            previous: from === null ? null : mark(from),
            watermark: mark(to),
          })
        )
      ),
    root,
    run,
    uninstall: (binary: string) => fs.remove(path.join(dir, binary)),
  };
});

const until = (check: Effect.Effect<boolean>) =>
  Effect.gen(function* poll() {
    for (let attempt = 0; attempt < 600 && !(yield* check); attempt += 1) {
      yield* Effect.sleep("50 millis");
    }
  });

const reasons = {
  behind: "Rebuilt image is behind its event",
  copy: "Source copy failed",
  decode: "Cell decode failed",
  table: "Unexpected tables",
  unmapped: "Unmapped cell",
  unseeded: "Missing seed",
};

it.live.prop(
  "a faulty cell is held while the others keep publishing, and it returns only once its whole chain reaches the newest event it missed",
  {
    fault: Schema.Literals([
      "behind",
      "copy",
      "decode",
      "table",
      "unmapped",
      "unseeded",
    ]),
    first: Schema.Boolean,
    running: Schema.Boolean,
  },
  ({ fault, first, running }) =>
    Effect.gen(function* poison() {
      const feed = yield* relay;
      const absent = fault === "unmapped" || fault === "unseeded";
      yield* feed.chain(good, { mark: 1 });
      yield* feed.chain(bad, { mark: 1 });
      yield* feed.inventory(...(absent ? [good] : [good, bad]));
      expect(yield* feed.run("seed")).toBe(0);

      if (fault === "unseeded") {
        yield* feed.inventory(good, bad);
      }

      const broken = fault === "decode" || fault === "table";

      yield* fault === "copy"
        ? feed.lose(bad)
        : feed.chain(bad, broken ? { fault, mark: 3 } : { mark: 1 });

      for (const n of [2, 3]) {
        yield* feed.cut(good, n);

        if (broken) {
          yield* feed.cut(bad, n, fault);
        }

        const cells = first ? [bad, good] : [good, bad];

        expect(
          yield* feed.run(
            "tail",
            cells.map((cell, index) => event(cell, n, n * 1000 + index * 100))
          )
        ).toBe(1);
        expect(yield* feed.cursor).toBe(
          String(1_800_000_000_000_000_100n + BigInt(n * 1000))
        );
        expect(yield* feed.published(good, n - 1, n)).toBe(true);

        const [hold, ...rest] = yield* feed.held;

        expect(rest).toEqual([]);
        expect(hold).toEqual({
          reason:
            fault === "unseeded" && n === 3 ? reasons.behind : reasons[fault],
          scope: bad.scope,
          watermark: mark(n),
        });
        expect(
          yield* feed.fs.exists(feed.path.join(feed.cache(bad), "outbox"))
        ).toBe(false);
      }

      yield* feed.inventory(good, bad);
      yield* feed.chain(bad, { mark: 2 });
      expect(yield* feed.run("tail")).toBe(1);
      expect(yield* feed.held).toMatchObject([
        { reason: reasons.behind, watermark: mark(3) },
      ]);

      if (running) {
        yield* feed.cut(good, 4);
        const before = yield* feed.cursor;

        expect(
          yield* feed.run(
            "tail",
            [event(good, 4, 4000)],
            { RETRY: "100 millis" },
            Effect.gen(function* heal() {
              yield* until(
                feed.cursor.pipe(Effect.map((cursor) => cursor !== before))
              );
              yield* feed.chain(bad, { mark: 3 });
              yield* until(
                feed.held.pipe(Effect.map((held) => held.length === 0))
              );
            }).pipe(Effect.orDie)
          )
        ).toBe(0);
        expect(yield* feed.published(good, 3, 4)).toBe(true);
      } else {
        yield* feed.chain(bad, { mark: 3 });
        expect(yield* feed.run("tail")).toBe(0);
      }

      expect(yield* feed.held).toEqual([]);
      expect(yield* feed.published(bad, absent ? null : 1, 3)).toBe(true);
      expect(yield* feed.fs.readFileString(feed.head(bad))).toBe(mark(3));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 240_000 }
);

it.live.prop(
  "a head, outbox or image that disagrees is held without retrying until the documented repair, and other cells keep publishing",
  { kind: Schema.Literals(["head", "outbox", "image"]) },
  ({ kind }) =>
    Effect.gen(function* disagreement() {
      const feed = yield* relay;
      yield* feed.inventory(bad, good);

      for (const cell of [good, bad]) {
        yield* feed.chain(cell, { mark: 1 });
        yield* feed.cut(cell, 2);
      }

      expect(yield* feed.run("seed")).toBe(0);
      const staged = feed.path.join(feed.cache(bad), mark(2));

      if (kind === "head") {
        yield* feed.fs.writeFileString(feed.head(bad), mark(9));
      } else if (kind === "image") {
        yield* feed.fs.remove(feed.path.join(feed.cache(bad), mark(1)));
      } else {
        expect(
          yield* feed.run("tail", [event(bad, 2, 1000)], {
            INTERRUPT: "journal",
          })
        ).toBe(77);
        yield* feed.fs.writeFileString(staged, "damaged");
      }

      yield* feed.chain(bad, { mark: 2 });
      const calls = feed.path.join(feed.root, "calls");
      yield* feed.fs.writeFileString(calls, "");

      expect(
        yield* feed.run(
          "tail",
          [event(good, 2, 2000)],
          { RETRY: "20 millis" },
          until(
            feed.published(good, 1, 2).pipe(Effect.orElseSucceed(() => false))
          ).pipe(Effect.andThen(Effect.sleep("1 second")))
        )
      ).toBe(1);
      expect(yield* feed.fs.readFileString(calls)).toBe("cut 2\n");
      expect(yield* feed.held).toMatchObject([
        {
          reason:
            kind === "outbox"
              ? "Invalid cell export"
              : "Unreconciled published head",
          scope: bad.scope,
        },
      ]);

      if (kind === "head") {
        yield* feed.fs.writeFileString(feed.head(bad), mark(1));
      } else if (kind === "image") {
        yield* feed.fs.writeFileString(
          feed.path.join(feed.cache(bad), mark(1)),
          ""
        );
        yield* feed.inventory(bad);
        expect(
          yield* feed.run("reseed", [], { REPLICA_DISCARD_APPROVED: "true" })
        ).toBe(0);
        yield* feed.inventory(good, bad);
      } else {
        yield* feed.fs.remove(feed.path.join(feed.cache(bad), "outbox"));
        yield* feed.fs.remove(staged);
      }

      expect(yield* feed.run("tail")).toBe(0);
      expect(yield* feed.held).toEqual([]);
      expect(yield* feed.published(bad, kind === "image" ? null : 1, 2)).toBe(
        true
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 120_000 }
);

it.live.prop(
  "a fault every cell shares stops the relay with the cursor unmoved and nothing held",
  { kind: Schema.Literals(["target", "decoder", "event"]) },
  ({ kind }) =>
    Effect.gen(function* shared() {
      const feed = yield* relay;
      yield* feed.inventory(good, bad);

      for (const cell of [good, bad]) {
        yield* feed.chain(cell, { mark: 1 });
        yield* feed.cut(cell, 2);
      }

      expect(yield* feed.run("seed")).toBe(0);
      const lines = [event(bad, 2, 1000), event(good, 2, 2000)];

      if (kind === "decoder") {
        yield* feed.uninstall("replica-restore");
      }

      expect(
        yield* feed.run(
          "tail",
          kind === "event" ? [...lines, "tail filer: closed"] : lines,
          kind === "target" ? { FAIL_TARGET: "1" } : {}
        )
      ).toBe(1);
      expect(yield* feed.cursor).toBe("");
      expect(yield* feed.held).toEqual([]);
      yield* feed.install("replica-restore");
      expect(yield* feed.run("tail", lines)).toBe(0);
      expect(yield* feed.published(good, 1, 2)).toBe(true);
      expect(yield* feed.published(bad, 1, 2)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 120_000 }
);

it.live.prop(
  "a new epoch is always read from the whole chain, never added to an image from the epoch before it",
  { seen: Schema.Boolean },
  ({ seen }) =>
    Effect.gen(function* epochs() {
      const feed = yield* relay;
      yield* feed.inventory(good);
      yield* feed.chain(good, { mark: 1 });
      yield* feed.cut(good, 2);
      expect(yield* feed.run("seed")).toBe(0);
      yield* feed.chain(good, { epoch: 2, mark: 3 });
      yield* feed.cut(good, 2, undefined, 2);
      yield* feed.cut(good, 3, undefined, 2);
      expect(
        yield* feed.run("tail", [
          event(good, 2, 1000),
          ...(seen ? [event(good, 2, 2000, 2)] : []),
          event(good, 3, 3000, 2),
        ])
      ).toBe(0);
      expect(
        yield* feed.fs.readFileString(feed.path.join(feed.root, "calls"))
      ).toBe("whole 1\ncut 2\nwhole 3\n");
      expect(yield* feed.fs.readFileString(feed.head(good))).toBe(mark(3, 2));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 }, timeout: 60_000 }
);
