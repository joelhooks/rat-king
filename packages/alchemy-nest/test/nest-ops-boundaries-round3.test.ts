import { it } from "@effect/vitest";
import { ByteSize, Effect, FileSystem, Option, Path, Schema } from "effect";
import { expect } from "vitest";

import { frontDeskJournalHealth } from "../../../stacks/nest/front-desk-journal.ts";
import { throwawayTarget } from "../../../stacks/nest/throwaway-target.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const id = integer(1, 1000);

const state = "/var/tmp/fixture-state";

const journal = `${state}/front-desk-send`;

const row = (n: number) => `${n.toString(16).padStart(64, "0")}.json`;

const info = (
  type: FileSystem.File.Info["type"],
  size: number | bigint
): FileSystem.File.Info => ({
  atime: Option.none(),
  birthtime: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 1n,
  gid: Option.none(),
  ino: Option.none(),
  mode: 0o600,
  mtime: Option.none(),
  nlink: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(size),
  type,
  uid: Option.none(),
});

const sampleJournal = (options: {
  readonly entries: ReadonlyMap<string, FileSystem.File.Info>;
  readonly keyLoss?: boolean;
  readonly rootType?: FileSystem.File.Info["type"];
}) => {
  const fs = FileSystem.makeNoop({
    exists: (path) =>
      Effect.succeed(
        path === `${journal}/.journal-key-loss` && options.keyLoss === true
      ),
    lstat: (path) =>
      Effect.sync(() => {
        if (path === journal) {
          return info(options.rootType ?? "Directory", 0);
        }

        const entry = options.entries.get(path.slice(journal.length + 1));

        if (entry === undefined) {
          throw new Error(`Unexpected stat ${path}`);
        }

        return entry;
      }),
    readDirectory: () => Effect.succeed([...options.entries.keys()]),
    realPath: () => Effect.succeed(state),
  });

  return frontDeskJournalHealth(state).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provide(Path.layer)
  );
};

it.effect.prop(
  "journal health counts only names in the owned digest filename namespace",
  [id, id],
  ([n, bytes]) =>
    Effect.gen(function* rowNamespace() {
      const entries = new Map([
        [row(n), info("File", bytes)],
        [`.pending-${n}`, info("File", 100_000)],
        [`${row(n)}.old`, info("File", 100_000)],
      ]);

      expect(yield* sampleJournal({ entries })).toEqual({
        bytes,
        keyLossReview: false,
        rows: 1,
        status: "ok",
      });
    })
);

it.effect.prop(
  "journal size counts lstat evidence for regular rows but never follows a symbolic link",
  [id, id],
  ([n, bytes]) =>
    Effect.gen(function* regularRows() {
      const entries = new Map([
        [row(n), info("File", bytes)],
        [row(n + 1), info("SymbolicLink", 1_000_000)],
      ]);

      expect(yield* sampleJournal({ entries })).toMatchObject({
        bytes,
        rows: 2,
      });
    })
);

const measureOccupancy = (n: number, size: number) =>
  sampleJournal({ entries: new Map([[row(n), info("File", size)]]) });

it.effect.prop(
  "journal occupancy warns at the 64 MiB threshold rather than one byte later",
  [id],
  ([n]) =>
    Effect.gen(function* occupancy() {
      expect((yield* measureOccupancy(n, 67_108_863)).status).toBe("ok");
      expect((yield* measureOccupancy(n, 67_108_864)).status).toBe("warn");
    })
);

it.effect.prop(
  "the health projection reports total rows but samples at most ten thousand sizes",
  [integer(1, 20)],
  ([excess]) =>
    Effect.gen(function* boundedJournalSample() {
      const entries = new Map(
        Array.from(
          { length: 10_000 + excess },
          (_, offset) =>
            [row(offset), info("File", offset < 10_000 ? 1 : 10_000)] as const
        )
      );

      expect(yield* sampleJournal({ entries })).toMatchObject({
        bytes: 10_000,
        rows: 10_000 + excess,
        status: "warn",
      });
    }),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "a key-loss marker is a review warning even for a small journal",
  [id],
  ([n]) =>
    Effect.gen(function* reviewRequired() {
      const entries = new Map([[row(n), info("File", n)]]);
      expect(yield* sampleJournal({ entries, keyLoss: true })).toEqual({
        bytes: n,
        keyLossReview: true,
        rows: 1,
        status: "warn",
      });
    })
);

it.effect.prop(
  "journal health reports large byte totals without unsafe numeric precision",
  [id],
  ([n]) =>
    Effect.gen(function* saturatedTotal() {
      const entries = new Map([
        [row(n), info("File", BigInt(Number.MAX_SAFE_INTEGER) + BigInt(n))],
      ]);

      expect(yield* sampleJournal({ entries })).toMatchObject({
        bytes: Number.MAX_SAFE_INTEGER,
        status: "warn",
      });
    })
);

it.effect.prop(
  "a non-directory journal location is refused before directory enumeration",
  [id, Schema.Literals(["File", "SymbolicLink"])],
  ([n, rootType]) =>
    Effect.gen(function* refusedDirectory() {
      const entries = new Map([[row(n), info("File", n)]]);

      const failure = yield* sampleJournal({ entries, rootType }).pipe(
        Effect.flip
      );

      expect(failure).toMatchObject({
        reason: "Front desk delivery not confirmed",
      });
    })
);

it.effect.prop(
  "throwaway defaults are applied only after a caller supplies an explicit external state directory",
  [id],
  ([n]) =>
    Effect.gen(function* defaultTarget() {
      const path = `/var/tmp/fence-fixture-${n}`;

      const target = yield* throwawayTarget(new Map([["--state", path]])).pipe(
        Effect.provide(Path.layer)
      );

      expect(target).toMatchObject({
        dataRoot: `${path}/data`,
        portBase: 28_020,
        state: path,
      });

      const missing = yield* throwawayTarget(
        new Map([["--name", `fixture-${n}`]])
      ).pipe(Effect.provide(Path.layer), Effect.flip);

      expect(missing.reason).toContain("--state <dir>");
    })
);

it.effect.prop(
  "an explicit throwaway data root is normalized independently from the state root",
  [id, integer(30_000, 60_000)],
  ([n, portBase]) =>
    Effect.gen(function* explicitTarget() {
      const statePath = `/var/tmp/state-fixture-${n}`;
      const dataRoot = `/var/tmp/data-fixture-${n}`;
      const name = `fixture${n}`;

      const target = yield* throwawayTarget(
        new Map([
          ["--data-root", `/var/tmp/fixture-unused/../data-fixture-${n}`],
          ["--name", name],
          ["--ports", `${portBase}-${portBase + 9}`],
          ["--state", statePath],
        ])
      ).pipe(Effect.provide(Path.layer));

      expect(target).toEqual({ dataRoot, name, portBase, state: statePath });
    })
);
