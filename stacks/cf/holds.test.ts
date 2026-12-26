import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Clock, Effect, FileSystem, Path, Schema, Stream } from "effect";
import type { Scope } from "effect";
import { constant, identity } from "effect/Function";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { cellKey, pendingKey } from "../../apps/mailbox/src/replica.ts";
import { textDigest } from "../../packages/alchemy-nest/src/files.ts";
import { beacon, contract, harness, mark, object, standin } from "./standin.ts";

const healthy = {
  failed: 0,
  lagMs: 300_000,
  quarantined: false,
  queued: 300,
};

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

const instant = (stamp: number) =>
  String(1_800_000_000_000_000_000n + BigInt(stamp));

const written = (
  scope: string,
  name: string,
  stamp: number,
  { level = "e1", rewrite = false } = {}
) =>
  JSON.stringify({
    directory: `/buckets/faux-cells/cells/${scope}/ltx/${level}/0000`,
    eventNotification: {
      newEntry: { name },
      oldEntry: rewrite ? { name } : null,
    },
    tsNs: instant(stamp),
  });

const removed = (scope: string, n: number, stamp: number, level = "e1") =>
  JSON.stringify({
    directory: `/buckets/faux-cells/cells/${scope}/ltx/${level}/0000`,
    eventNotification: { newEntry: null, oldEntry: { name: object(n) } },
    tsNs: instant(stamp),
  });

const older = (text: string) => text.replace("rowid", "order");

const event = (cell: Cell, n: number, stamp: number, epoch = 1) =>
  written(cell.scope, object(n), stamp, { level: `e${epoch}` });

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

  const agree = Effect.fn("test.agree")(function* agree(
    change: (text: string) => string = identity,
    age = 0
  ) {
    const now = yield* Clock.currentTimeMillis;
    const draft = path.join(dir, "contract");
    yield* fs.writeFileString(draft, change(beacon(now - age)));
    yield* fs.rename(draft, path.join(target, "contract"));
  });

  yield* agree();
  const logs: string[] = [];

  const install = (binary: string) =>
    fs.writeFileString(path.join(dir, binary), standin, { mode: 0o700 });

  yield* fs.symlink(process.execPath, path.join(dir, "node"));
  yield* install("rclone");
  yield* install("replica-restore");

  const ltx = (cell: Cell) =>
    path.join(root, `source:faux-cells/cells/${cell.scope}/ltx`);

  const chain = Effect.fn("test.chain")(function* chain(
    cell: Cell,
    state: {
      readonly epoch?: number;
      readonly fault?: string;
      readonly gate?: boolean;
      readonly mark: number;
      readonly value?: string;
    }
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

  const run = Effect.fn("test.run")(function* run(
    mode: "reseed" | "seed" | "tail",
    lines: readonly string[] = [],
    env: Record<string, string | undefined> = {},
    during: Stream.Stream<string> = Stream.empty
  ) {
    const feed = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["--input-type=module", "-e", harness, "feed", mode],
        {
          cwd: import.meta.dirname,
          env: {
            PATH: dir,
            REPLICA_FEED_APPROVED: "true",
            REPLICA_INVENTORY: inventory,
            REPLICA_SCRATCH: root,
            ...env,
          },
          stderr: "ignore",
          stdin: Stream.fromIterable(lines).pipe(
            Stream.concat(during),
            Stream.map((line) => new TextEncoder().encode(`${line}\n`))
          ),
        }
      )
    );

    const turn = logs.push("") - 1;
    yield* feed.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.sync(() => {
          logs[turn] = `${logs[turn]}${text}`;
        })
      )
    );

    return yield* feed.exitCode;
  }, Effect.scoped);

  const place = Effect.fn("test.place")(function* place(
    cell: Cell,
    level: string,
    name: string
  ) {
    const folder = path.join(ltx(cell), level);
    yield* fs.makeDirectory(path.join(folder, "0000"), { recursive: true });
    yield* fs.writeFileString(path.join(folder, "0000", name), "{}");
  });

  const cache = (cell: Cell) =>
    path.join(root, textDigest(`${cellKey(cell)}:${cell.scope}`));

  const calls = path.join(root, "calls");

  return {
    agree,
    cache,
    calls: fs.readFileString(calls).pipe(Effect.orElseSucceed(() => "")),
    chain,
    cursor: fs
      .readFileString(path.join(root, "resume-ns"))
      .pipe(Effect.orElseSucceed(() => "")),
    cut,
    disagree: fs.remove(path.join(target, "contract")),
    forget: fs.writeFileString(calls, ""),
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
    listing: (text: string) => fs.writeFileString(inventory, text),
    logs,
    lose: (cell: Cell, level = "") =>
      fs.remove(path.join(ltx(cell), level), { recursive: true }),
    path,
    place,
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
    retire: (cell: Cell, text: string) =>
      fs.writeFileString(path.join(ltx(cell), "retired.json"), text),
    root,
    run,
    uninstall: (binary: string) => fs.remove(path.join(dir, binary)),
  };
});

const until = (check: Effect.Effect<boolean>) =>
  Effect.gen(function* poll() {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (yield* check) {
        return true;
      }

      yield* Effect.sleep("50 millis");
    }

    return false;
  });

const wait = (effect: Effect.Effect<void>) =>
  Stream.fromEffect(effect).pipe(Stream.drain);

const Mark = Schema.Int.check(Schema.isBetween({ maximum: 99, minimum: 1 }));

const every = <A, E>(
  cases: readonly A[],
  body: (
    each: A
  ) => Effect.Effect<void, E, NodeServices.NodeServices | Scope.Scope>
) =>
  Effect.forEach(cases, (each) => Effect.scoped(body(each)), {
    concurrency: 3,
    discard: true,
  }).pipe(Effect.provide(NodeServices.layer));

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
  { first: Schema.Boolean, running: Schema.Boolean },
  ({ first, running }) =>
    every(
      ["behind", "copy", "decode", "table", "unmapped", "unseeded"] as const,
      Effect.fnUntraced(function* poison(fault) {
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
              wait(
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
      })
    ),
  { arbitrary: { runs: 3 }, timeout: 240_000 }
);

it.live.prop(
  "a head, outbox or image that disagrees is held without retrying until the documented repair, whatever else arrives for it, and other cells keep publishing",
  { first: Schema.Boolean },
  ({ first }) =>
    every(
      ["head", "outbox", "image"] as const,
      Effect.fnUntraced(function* disagreement(kind) {
        const feed = yield* relay;
        yield* feed.inventory(...(first ? [bad, good] : [good, bad]));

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
        yield* feed.forget;
        const published = yield* feed.fs.readFileString(feed.head(bad));

        expect(
          yield* feed.run(
            "tail",
            [written(bad.scope, "junk", 1500), event(good, 2, 2000)],
            { RETRY: "20 millis" },
            wait(
              until(
                feed
                  .published(good, 1, 2)
                  .pipe(Effect.orElseSucceed(() => false))
              ).pipe(Effect.andThen(Effect.sleep("1 second")))
            )
          )
        ).toBe(1);
        expect(yield* feed.calls).toBe("cut 2\n");
        expect(yield* feed.fs.readFileString(feed.head(bad))).toBe(published);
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
      })
    ),
  { arbitrary: { runs: 2 }, timeout: 240_000 }
);

const faults = new Map<string, Record<string, string | undefined>>([
  ["environment", { REPLICA_SCRATCH: undefined }],
  ["source", { FAIL_SOURCE: "1" }],
  ["target", { FAIL_TARGET: "1" }],
]);

const refusals = {
  absent: "Standby contract unavailable",
  decoder: "NotFound in ChildProcess.spawn",
  differs: "Standby contract differs from this relay",
  disk: "in FileSystem.open",
  environment: "Missing or invalid environment",
  event: "Invalid metadata event",
  inventory: "Invalid configuration file",
  source: "Source store unavailable",
  target: "Object transfer failed",
};

it.live.prop(
  "a fault every cell shares stops the relay with a logged reason, the cursor unmoved and nothing held",
  { first: Schema.Boolean },
  ({ first }) =>
    every(
      [
        "absent",
        "decoder",
        "differs",
        "disk",
        "environment",
        "event",
        "inventory",
        "source",
        "target",
      ] as const,
      Effect.fnUntraced(function* shared(kind) {
        const feed = yield* relay;
        yield* feed.inventory(good, bad);

        for (const cell of [good, bad]) {
          yield* feed.chain(cell, { mark: 1 });
          yield* feed.cut(cell, 2);
        }

        expect(yield* feed.run("seed")).toBe(0);
        const [one, two] = first ? [bad, good] : [good, bad];
        const lines = [event(one, 2, 1000), event(two, 2, 2000)];

        const probe = feed.path.join(feed.root, "probe");

        if (kind === "decoder") {
          yield* feed.uninstall("replica-restore");
        } else if (kind === "absent") {
          yield* feed.disagree;
        } else if (kind === "differs") {
          yield* feed.agree(older);
        } else if (kind === "inventory") {
          yield* feed.listing("[]");
        } else if (kind === "disk") {
          yield* feed.fs.makeDirectory(probe);
          yield* feed.lose(bad);
        }

        expect(
          yield* feed.run(
            "tail",
            kind === "event" ? [...lines, "tail filer: closed"] : lines,
            faults.get(kind) ?? {}
          )
        ).toBe(1);
        const log = feed.logs.at(-1);
        expect(log).toContain("REPLICA_FEED_REFUSED");
        expect(log).toContain(refusals[kind]);
        expect(log).not.toContain(feed.root);
        expect(yield* feed.cursor).toBe("");
        expect(yield* feed.held).toEqual([]);

        if (kind === "disk") {
          yield* feed.fs.remove(probe, { recursive: true });
          yield* feed.chain(bad, { mark: 1 });
          yield* feed.cut(bad, 2);
        }

        yield* feed.install("replica-restore");
        yield* feed.agree();
        yield* feed.inventory(good, bad);
        expect(yield* feed.run("tail", lines)).toBe(0);
        expect(yield* feed.published(good, 1, 2)).toBe(true);
        expect(yield* feed.published(bad, 1, 2)).toBe(true);
      })
    ),
  { arbitrary: { runs: 2 }, timeout: 240_000 }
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
      expect(yield* feed.calls).toBe("whole 1\ncut 2\nwhole 3\n");
      expect(yield* feed.fs.readFileString(feed.head(good))).toBe(mark(3, 2));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 }, timeout: 60_000 }
);

it.live.prop(
  "a seed publishes nothing until the standby has just advertised this relay's own contract",
  { held: Mark },
  ({ held }) =>
    every(
      ["absent", "ahead", "differs", "stale", "undated"] as const,
      Effect.fnUntraced(function* unpaired(kind) {
        const feed = yield* relay;
        yield* feed.inventory(good);
        yield* feed.chain(good, { mark: held });

        const late = "Standby contract is stale";

        const { publish, reason } = {
          absent: { publish: feed.disagree, reason: refusals.absent },
          ahead: { publish: feed.agree(identity, -330_000), reason: late },
          differs: { publish: feed.agree(older), reason: refusals.differs },
          stale: { publish: feed.agree(identity, 330_000), reason: late },
          undated: {
            publish: feed.agree(constant(contract)),
            reason: refusals.differs,
          },
        }[kind];

        yield* publish;
        expect(yield* feed.run("seed")).toBe(1);
        expect(feed.logs.at(-1)).toContain(reason);
        expect(yield* feed.published(good, null, held)).toBe(false);
        yield* feed.agree(identity, 200_000);
        expect(yield* feed.run("seed")).toBe(0);
        expect(yield* feed.published(good, null, held)).toBe(true);
      })
    ),
  { arbitrary: { runs: 2 }, timeout: 240_000 }
);

it.live.prop(
  "a standby contract that changes while the relay runs stops it before the next window or retry",
  { first: Schema.Boolean },
  ({ first }) =>
    every(
      [false, true],
      Effect.fnUntraced(function* changed(retry) {
        const feed = yield* relay;
        yield* feed.inventory(...(first ? [bad, good] : [good, bad]));

        for (const cell of [good, bad]) {
          yield* feed.chain(cell, { mark: 1 });
          yield* feed.cut(good, 2);
          yield* feed.cut(good, 3);
        }

        expect(yield* feed.run("seed")).toBe(0);

        if (retry) {
          expect(yield* feed.run("tail", [event(bad, 2, 1000)])).toBe(1);
        }

        const turned = until(
          feed.cursor.pipe(Effect.map((cursor) => cursor === instant(2000)))
        ).pipe(
          Effect.andThen(feed.agree(older).pipe(Effect.orDie)),
          Effect.as(retry ? [] : [event(good, 3, 3000)])
        );

        expect(
          yield* feed.run(
            "tail",
            [event(good, 2, 2000)],
            retry ? { RETRY: "100 millis" } : {},
            Stream.fromIterableEffect(turned).pipe(Stream.concat(Stream.never))
          )
        ).toBe(1);
        expect(feed.logs.at(-1)).toContain(refusals.differs);
        expect(yield* feed.cursor).toBe(instant(2000));
        expect(yield* feed.published(good, 1, 2)).toBe(true);
        expect(yield* feed.published(good, 2, 3)).toBe(false);
      })
    ),
  { arbitrary: { runs: 2 }, timeout: 240_000 }
);

it.live.prop(
  "an object the relay cannot place holds only its own cell; a stray file never blocks its return, a stray epoch folder does until it is removed",
  { first: Schema.Boolean },
  ({ first }) =>
    every(
      ["epoch", "filename", "huge", "order", "scope"] as const,
      Effect.fnUntraced(function* oddity(kind) {
        const feed = yield* relay;
        yield* feed.inventory(...(first ? [bad, good] : [good, bad]));

        for (const cell of [good, bad]) {
          yield* feed.chain(cell, { mark: 1 });
          yield* feed.cut(cell, 2);
        }

        expect(yield* feed.run("seed")).toBe(0);
        const scope = kind === "scope" ? "Odd Class:é/facets/a" : bad.scope;

        const [level, name] = {
          epoch: ["e01", object(2)] as const,
          filename: ["e1", "scratch.tmp"] as const,
          huge: [`e${2n ** 64n}`, object(2)] as const,
          order: ["e1", object(1, 2)] as const,
          scope: ["e1", object(2)] as const,
        }[kind];

        const odd = written(scope, name, 1000, { level });

        if (kind !== "scope") {
          yield* feed.place(bad, level, name);
        }

        expect(yield* feed.run("tail", [odd, event(good, 2, 2000)])).toBe(1);
        expect(yield* feed.cursor).toBe(instant(2000));
        expect(yield* feed.published(good, 1, 2)).toBe(true);
        expect(yield* feed.held).toEqual([
          {
            reason:
              kind === "scope"
                ? reasons.unmapped
                : "Unrecognised source object",
            scope,
            watermark: kind === "scope" ? mark(2) : null,
          },
        ]);

        if (kind !== "scope") {
          yield* feed.chain(bad, { mark: 2 });

          if (kind === "epoch" || kind === "huge") {
            expect(yield* feed.run("tail")).toBe(1);
            expect(yield* feed.held).toMatchObject([
              { reason: reasons.decode, scope },
            ]);
            expect(yield* feed.published(bad, 1, 2)).toBe(false);
            yield* feed.lose(bad, level);
          }

          expect(yield* feed.run("tail")).toBe(0);
          expect(yield* feed.held).toEqual([]);
          expect(yield* feed.published(bad, 1, 2)).toBe(true);
        }
      })
    ),
  { arbitrary: { runs: 2 }, timeout: 240_000 }
);

it.live.prop(
  "a rewritten transaction at or below the published head is read again, and a changed one holds the cell until its source moves on",
  { at: Schema.Literals([1, 2]) },
  ({ at }) =>
    every(
      [
        { changed: false, rewrite: "none" },
        { changed: false, rewrite: "overwritten" },
        { changed: false, rewrite: "recreated" },
        { changed: true, rewrite: "none" },
        { changed: true, rewrite: "overwritten" },
        { changed: true, rewrite: "recreated" },
      ] as const,
      Effect.fnUntraced(function* rewritten({ changed, rewrite }) {
        const feed = yield* relay;
        yield* feed.inventory(good);
        yield* feed.chain(good, { mark: 1 });
        yield* feed.cut(good, 2);
        expect(yield* feed.run("seed")).toBe(0);
        expect(yield* feed.run("tail", [event(good, 2, 1000)])).toBe(0);
        yield* feed.chain(good, {
          mark: 2,
          value: changed ? "rewritten" : "",
        });
        yield* feed.forget;
        const reread = rewrite !== "none";
        const found = reread && changed;

        expect(
          yield* feed.run("tail", [
            ...(rewrite === "recreated" ? [removed(good.scope, at, 1900)] : []),
            written(good.scope, object(at), 2000, {
              rewrite: rewrite === "overwritten",
            }),
          ])
        ).toBe(found ? 1 : 0);
        expect(yield* feed.calls).toBe(reread ? "whole 2\n" : "");
        expect(yield* feed.held).toMatchObject(
          found ? [{ reason: "Source rewrote its published head" }] : []
        );
        expect(yield* feed.fs.readFileString(feed.head(good))).toBe(mark(2));
        yield* feed.chain(good, { mark: 3 });
        yield* feed.cut(good, 3);
        expect(yield* feed.run("tail", [event(good, 3, 3000)])).toBe(0);
        expect(yield* feed.held).toEqual([]);
        expect(yield* feed.published(good, 2, 3)).toBe(true);
      })
    ),
  { arbitrary: { runs: 3 }, timeout: 240_000 }
);

it.live.prop(
  "a deleted object makes the relay read its cell again unless the source retired that epoch, and never holds a cell it has not published",
  { changed: Schema.Boolean },
  ({ changed }) =>
    every(
      ["absent", "kept", "later", "retired", "unreadable"] as const,
      Effect.fnUntraced(function* deleted(kind) {
        const feed = yield* relay;
        yield* feed.inventory(good);
        yield* feed.chain(good, { mark: 1 });
        yield* feed.cut(good, 2);
        expect(yield* feed.run("seed")).toBe(0);
        expect(yield* feed.run("tail", [event(good, 2, 1000)])).toBe(0);
        yield* feed.chain(good, { mark: 2, value: changed ? "changed" : "" });

        const retirement = {
          absent: "",
          kept: '{"retired_below":1}',
          later: '{"retired_below":2}',
          retired: '{"retired_below":2}',
          unreadable: "{",
        }[kind];

        if (retirement !== "") {
          yield* feed.retire(good, retirement);
        }

        yield* feed.inventory(good, bad);
        yield* feed.forget;
        const reread = kind !== "retired";
        const found = reread && changed;

        expect(
          yield* feed.run("tail", [
            ...(kind === "later" ? [removed(good.scope, 1, 1900, "e2")] : []),
            removed(good.scope, 1, 2000),
            removed(bad.scope, 1, 2100),
            removed("AuthTokens:gone", 1, 2200),
          ])
        ).toBe(found ? 1 : 0);
        expect(yield* feed.calls).toBe(reread ? "whole 2\n" : "");
        expect(yield* feed.held).toMatchObject(
          found
            ? [
                {
                  reason: "Source rewrote its published head",
                  scope: good.scope,
                },
              ]
            : []
        );
        expect(yield* feed.cursor).toBe(instant(2200));
      })
    ),
  { arbitrary: { runs: 2 }, timeout: 240_000 }
);

it.live.prop(
  "a held cell's rebuild never delays another cell, and what arrives for it meanwhile is published or keeps it held",
  { first: Schema.Boolean },
  ({ first }) =>
    every(
      ["cut", "none", "odd", "removal", "seed"] as const,
      Effect.fnUntraced(function* overlap(arrival) {
        const feed = yield* relay;
        yield* feed.inventory(...(arrival === "seed" ? [bad] : [good, bad]));
        yield* feed.chain(good, { mark: 1 });
        yield* feed.chain(bad, { mark: 1 });
        yield* feed.cut(good, 2);
        yield* feed.cut(bad, 3);
        expect(yield* feed.run("seed")).toBe(0);
        yield* feed.inventory(...(first ? [bad, good] : [good, bad]));
        expect(yield* feed.run("tail", [event(bad, 2, 1000)])).toBe(1);
        yield* feed.chain(bad, { gate: true, mark: 2 });
        yield* feed.forget;
        const seeding = arrival === "seed";

        const lines = [
          event(good, 2, 2000),
          ...(arrival === "cut" ? [event(bad, 3, 3000)] : []),
          ...(arrival === "odd" ? [written(bad.scope, "junk", 3000)] : []),
          ...(arrival === "removal" ? [removed(bad.scope, 2, 3000)] : []),
        ];

        const started = until(
          feed.calls.pipe(Effect.map((calls) => calls.includes("whole 2")))
        );

        const ahead = seeding
          ? feed.published(good, null, 1)
          : feed.cursor.pipe(
              Effect.map(
                (cursor) => cursor === instant(arrival === "none" ? 2000 : 3000)
              )
            );

        let passed = false;

        const open = until(
          started.pipe(Effect.andThen(ahead), Effect.orDie)
        ).pipe(
          Effect.andThen(ahead),
          Effect.tap((seen) =>
            Effect.sync(() => {
              passed = seen;
            })
          ),
          Effect.andThen(
            feed.fs.writeFileString(feed.path.join(feed.root, "gate"), "")
          ),
          Effect.orDie
        );

        const [code] = yield* Effect.all(
          [
            seeding
              ? feed.run("seed")
              : feed.run(
                  "tail",
                  [],
                  { RETRY: "1 hour" },
                  Stream.fromIterableEffect(
                    started.pipe(Effect.as(lines))
                  ).pipe(Stream.concat(wait(open)))
                ),
            seeding ? open : Effect.void,
          ],
          { concurrency: "unbounded" }
        );

        expect(passed).toBe(true);
        expect((yield* feed.calls).split("whole 2").length - 1).toBe(
          arrival === "removal" ? 2 : 1
        );
        expect(code).toBe(arrival === "odd" ? 1 : 0);
        expect(yield* feed.published(bad, 1, 2)).toBe(true);
        expect(yield* feed.held).toMatchObject(
          arrival === "odd" ? [{ reason: "Unrecognised source object" }] : []
        );
        expect(yield* feed.fs.readFileString(feed.head(bad))).toBe(
          mark(arrival === "cut" ? 3 : 2)
        );
        expect(
          yield* feed.published(good, seeding ? null : 1, seeding ? 1 : 2)
        ).toBe(true);
      })
    ),
  { arbitrary: { runs: 2 }, timeout: 240_000 }
);

it.live.prop(
  "a contract that changes during a long seed or reseed stops it before the next cell is published",
  { first: Schema.Boolean },
  ({ first }) =>
    every(
      ["reseed", "seed"] as const,
      Effect.fnUntraced(function* lengthy(mode) {
        const feed = yield* relay;
        const [one, two] = first ? [good, bad] : [bad, good];
        const next = mode === "seed" ? 1 : 2;
        yield* feed.inventory(one, two);

        if (mode === "reseed") {
          yield* feed.chain(one, { mark: 1 });
          yield* feed.chain(two, { mark: 1 });
          expect(yield* feed.run("seed")).toBe(0);
        }

        yield* feed.chain(one, { mark: next });
        yield* feed.chain(two, { gate: true, mark: next });
        yield* feed.forget;

        const [code] = yield* Effect.all(
          [
            feed.run(mode, [], {
              REPLICA_DISCARD_APPROVED: "true",
              RETRY: "20 millis",
            }),
            until(
              feed.calls.pipe(
                Effect.map((calls) => calls === `whole ${next}\n`.repeat(2))
              )
            ).pipe(
              Effect.andThen(feed.agree(older)),
              Effect.andThen(Effect.sleep("50 millis")),
              Effect.andThen(
                feed.fs.writeFileString(feed.path.join(feed.root, "gate"), "")
              )
            ),
          ],
          { concurrency: "unbounded" }
        );

        expect(code).toBe(1);
        expect(feed.logs.at(-1)).toContain(refusals.differs);
        expect(yield* feed.published(one, null, next)).toBe(true);
        expect(yield* feed.published(two, null, next)).toBe(false);
        expect(
          yield* feed.fs.exists(feed.path.join(feed.cache(two), "outbox"))
        ).toBe(false);
        expect(yield* feed.held).toEqual([]);
      })
    ),
  { arbitrary: { runs: 2 }, timeout: 240_000 }
);

it.live(
  "an idle relay logs once when the standby stops finishing, fails, quarantines or falls behind, and once when it recovers, and never stops for it",
  () =>
    every(
      [
        { change: { failed: 1 }, fault: "Cuts failed" },
        { change: { finished: -300_001 }, fault: "No finished pass" },
        { change: { lagMs: 300_001 }, fault: "Lag too long" },
        { change: { quarantined: true }, fault: "Cuts quarantined" },
        { change: { queued: 301 }, fault: "Backlog too large" },
        { change: undefined, fault: "No finished pass" },
      ],
      Effect.fnUntraced(function* ailing({ change, fault }) {
        const feed = yield* relay;
        const now = yield* Clock.currentTimeMillis;
        const well = beacon(now, { ...healthy, finished: now });

        const unwell =
          change === undefined
            ? beacon(now)
            : beacon(now, {
                ...healthy,
                ...change,
                finished: now + (change.finished ?? 0),
              });

        yield* feed.inventory(good);
        yield* feed.chain(good, { mark: 1 });
        yield* feed.cut(good, 2);
        yield* feed.agree(constant(well));
        expect(yield* feed.run("seed")).toBe(0);

        const noticed: boolean[] = [];

        const logged = (text: string) =>
          until(
            Effect.sync(() => feed.logs.at(-1)?.includes(text) === true)
          ).pipe(Effect.map((met) => noticed.push(met)));

        expect(
          yield* feed.run(
            "tail",
            [],
            { RETRY: "20 millis" },
            Stream.fromEffect(
              Effect.gen(function* decline() {
                yield* feed.agree(constant(unwell));
                yield* logged("REPLICA_STANDBY_FAULT");
                yield* Effect.sleep("300 millis");
                yield* feed.agree(constant(well));
                yield* logged("REPLICA_STANDBY_RECOVERED");

                return event(good, 2, 2000);
              }).pipe(Effect.orDie)
            )
          )
        ).toBe(0);
        expect(noticed).toEqual([true, true]);
        const [log = ""] = feed.logs.slice(-1);
        expect(feed.logs[0]).not.toContain("REPLICA_STANDBY_");
        expect(log.split("REPLICA_STANDBY_FAULT")).toHaveLength(2);
        expect(log.split("REPLICA_STANDBY_RECOVERED")).toHaveLength(2);
        expect(log).toContain(fault);
        expect(yield* feed.published(good, 1, 2)).toBe(true);
      })
    ),
  { timeout: 240_000 }
);
