import { it } from "@effect/vitest";
import {
  ByteSize,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";
import { expect } from "vitest";

import { enrolledName } from "../src/t3-enrollment.ts";

const count = Schema.Int.check(Schema.isBetween({ maximum: 900, minimum: 1 }));

const writable = Schema.Literals([0o040, 0o020, 0o010, 0o004, 0o002, 0o001]);

const unsafeType = Schema.Literals(["SymbolicLink", "Socket", "FIFO"]);

const home = "/fixture-home";

const stat = (
  type: FileSystem.File.Info["type"],
  mode: number
): FileSystem.File.Info => ({
  atime: Option.none(),
  birthtime: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 0n,
  gid: Option.none(),
  ino: Option.none(),
  mode,
  mtime: Option.none(),
  nlink: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(0),
  type,
  uid: Option.none(),
});

const record = (n: number) => ({
  enrolledAt: "fixture-time",
  lane: "validation",
  name: `fixture/row-${n}`,
  project: "fixture",
  row: `row-${n}`,
});

const probe = (options: {
  readonly body: string;
  readonly file?: FileSystem.File.Info;
  readonly folder?: FileSystem.File.Info;
  readonly id: string;
}) =>
  Effect.gen(function* custody() {
    const reads: string[] = [];
    const stats: string[] = [];

    const fs = FileSystem.makeNoop({
      lstat: (path) =>
        Effect.sync(() => {
          stats.push(path);

          return path.endsWith(".json")
            ? (options.file ?? stat("File", 0o600))
            : (options.folder ?? stat("Directory", 0o700));
        }),
      readFileString: (path) =>
        Effect.sync(() => {
          reads.push(path);

          return options.body;
        }),
    });

    const name = yield* enrolledName(options.id).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provide(
        Layer.merge(
          Path.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } }))
        )
      )
    );

    return { name, reads, stats };
  });

it.effect.prop(
  "240 characters is the legacy filename boundary; longer IDs require a raw-ID binding",
  [count],
  ([n]) =>
    Effect.gen(function* lengthBoundary() {
      const id = `${n}`.padEnd(240, "x");
      const body = JSON.stringify(record(n));
      const accepted = yield* probe({ body, id });
      const longer = `${id}x`;
      const denied = yield* probe({ body, id: longer });

      const bound = yield* probe({
        body: JSON.stringify({ ...record(n), threadId: longer }),
        id: longer,
      });

      expect(accepted.name).toEqual(Option.some(record(n).name));
      expect(accepted.reads[0]).toMatch(new RegExp(`/${id}\\.json$`, "u"));
      expect(denied.name).toEqual(Option.none());
      expect(bound.name).toEqual(Option.some(record(n).name));
      expect(bound.reads[0]).toMatch(/\/~[0-9a-f]{64}\.json$/u);
    })
);

it.effect.prop(
  "control characters in raw thread IDs are rejected before filesystem lookup",
  [count, Schema.Literals(["\u0000", "\u0007", "\u007F"])],
  ([n, start]) =>
    Effect.gen(function* invalidFirst() {
      expect(
        yield* probe({ body: JSON.stringify(record(n)), id: `${start}${n}` })
      ).toEqual({ name: Option.none(), reads: [], stats: [] });
    })
);

it.effect.prop(
  "each group or other mode bit disqualifies a record before reading it",
  [count, writable],
  ([n, permission]) =>
    Effect.gen(function* privateFile() {
      expect(
        yield* probe({
          body: JSON.stringify(record(n)),
          file: stat("File", 0o600 + permission),
          id: `thread${n}`,
        })
      ).toMatchObject({ name: Option.none(), reads: [] });
    })
);

it.effect.prop(
  "each group or other mode bit on the directory also disqualifies the record",
  [count, writable],
  ([n, permission]) =>
    Effect.gen(function* privateFolder() {
      expect(
        yield* probe({
          body: JSON.stringify(record(n)),
          folder: stat("Directory", 0o700 + permission),
          id: `thread${n}`,
        })
      ).toMatchObject({ name: Option.none(), reads: [] });
    })
);

it.effect.prop(
  "private inodes that are not ordinary files cannot supply an enrollment",
  [count, unsafeType],
  ([n, type]) =>
    Effect.gen(function* fileKind() {
      expect(
        yield* probe({
          body: JSON.stringify(record(n)),
          file: stat(type, 0o600),
          id: `thread${n}`,
        })
      ).toMatchObject({ name: Option.none(), reads: [] });
    })
);

it.effect.prop(
  "a private non-directory cannot serve as the enrollment root",
  [count, unsafeType],
  ([n, type]) =>
    Effect.gen(function* folderKind() {
      expect(
        yield* probe({
          body: JSON.stringify(record(n)),
          folder: stat(type, 0o700),
          id: `thread${n}`,
        })
      ).toMatchObject({ name: Option.none(), reads: [] });
    })
);

it.effect.prop(
  "a structurally complete unqualified name is rejected rather than inferred from project metadata",
  [count],
  ([n]) =>
    Effect.gen(function* qualified() {
      const result = yield* probe({
        body: JSON.stringify({ ...record(n), name: `row-${n}` }),
        id: `thread${n}`,
      });

      expect(result.name).toEqual(Option.none());
      expect(result.reads).toHaveLength(1);
    })
);

it.effect.prop(
  "a record missing enrollment metadata does not convey the recorded identity",
  [count, Schema.Literals(["enrolledAt", "lane", "project", "row"])],
  ([n, omitted]) =>
    Effect.gen(function* completeRecord() {
      const body = JSON.stringify(
        Object.fromEntries(
          Object.entries(record(n)).filter(([key]) => key !== omitted)
        )
      );

      expect((yield* probe({ body, id: `thread${n}` })).name).toEqual(
        Option.none()
      );
    })
);
