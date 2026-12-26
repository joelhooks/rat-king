import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { exportCell } from "./export.ts";

const bin = process.env.REPLICA_TEST_BIN ?? "";

const first = "0000000000000001-0000000000000001.ltx";

const second = "0000000000000002-0000000000000002.ltx";

const third = "0000000000000003-0000000000000003.ltx";

const query = (file: string, statement: string) => {
  const db = new DatabaseSync(file, { readOnly: true });

  try {
    return db.prepare(statement).all();
  } finally {
    db.close();
  }
};

const subject = (file: string) => query(file, "SELECT jti FROM tokens");

const controls = (file: string) =>
  query(
    file,
    "SELECT name FROM sqlite_schema WHERE name GLOB '_litestream_*' ORDER BY name"
  );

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
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 }, skip: bin === "", timeout: 60_000 }
);

const Row = Schema.Int.check(Schema.isBetween({ maximum: 2000, minimum: 1 }));

const Tokens = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      tokens: Schema.Struct({
        removed: Schema.Array(Schema.Unknown),
        rows: Schema.Array(Schema.Unknown),
      }),
    }),
  })
);

const id = (row: number) => `t${String(row).padStart(5, "0")}`;

it.live.prop(
  "a commit fenced off by a new epoch never reaches the replica: the image from before the change refuses the new epoch, and the whole chain exports only the successor's rows",
  { fenced: Row, successor: Row },
  ({ fenced, successor }) =>
    Effect.gen(function* fork() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped();

      const run = (binary: string, args: string[]) =>
        spawner
          .string(
            ChildProcess.make(path.join(bin, binary), args, {
              stderr: "ignore",
            })
          )
          .pipe(Effect.map((output) => output.trim()));

      yield* run("cell", [
        dir,
        `CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti));
         CREATE TABLE tokens_by_expiry (place INTEGER PRIMARY KEY,issuer TEXT NOT NULL,jti TEXT NOT NULL);
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000)
         INSERT INTO tokens SELECT 'fixture',printf('t%05d',i),100 FROM n`,
        `UPDATE tokens SET exp=666 WHERE jti='${id(fenced)}'`,
        `UPDATE tokens SET exp=777 WHERE jti='${id(successor)}'`,
      ]);

      const root = path.join(dir, "ltx");
      const before = path.join(dir, "before");
      const level = path.join(before, "e1/0000");
      yield* fs.makeDirectory(level, { recursive: true });
      yield* fs.copyFile(
        path.join(root, "e1/0000", first),
        path.join(level, first)
      );

      const seed = path.join(dir, "seed.sqlite");
      const extended = path.join(dir, "extended.sqlite");
      const refused = path.join(dir, "refused.sqlite");
      const rebuilt = path.join(dir, "rebuilt.sqlite");
      const old = "0000000000000001:0000000000000001";
      const stale = "0000000000000001:0000000000000002";
      const mark = "0000000000000002:0000000000000003";
      expect(yield* run("restore", [before, seed])).toBe(old);
      expect(
        yield* run("restore", [
          path.join(root, "e1/0000", second),
          extended,
          seed,
          old,
          "1",
        ])
      ).toBe(stale);

      for (const [image, held, name] of [
        [seed, old, second],
        [extended, stale, third],
      ] as const) {
        expect(
          yield* run("restore", [
            path.join(root, "e2/0000", name),
            refused,
            image,
            held,
            "2",
          ])
        ).toBe("");
        expect(yield* fs.exists(refused)).toBe(false);
      }

      expect(yield* run("restore", [root, rebuilt])).toBe(mark);

      const cut = (file: string, prior: string, watermark: string) =>
        Schema.decodeSync(Tokens)(
          exportCell(
            {
              binding: "AUTH_TOKENS",
              name: "did:web:cfpreview-test.test.invalid",
            },
            mark,
            file,
            { file: prior, watermark }
          ).body
        ).data.tokens;

      const token = (row: number, exp: number) => [
        row,
        "fixture",
        id(row),
        exp,
      ];

      expect(cut(rebuilt, seed, old)).toEqual({
        removed: [token(successor, 100)],
        rows: [token(successor, 777)],
      });
      expect(cut(extended, seed, old).rows).toEqual([token(fenced, 666)]);
      expect(controls(rebuilt)).toEqual([
        { name: "_litestream_lock" },
        { name: "_litestream_seq" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 }, skip: bin === "", timeout: 60_000 }
);

it.live.skipIf(bin === "")(
  "a file celld would not name never changes the image, and a folder it would not name refuses the whole cell until it is removed",
  () =>
    Effect.gen(function* strays() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped();

      const run = (binary: string, args: string[]) =>
        spawner.string(
          ChildProcess.make(path.join(bin, binary), args, { stderr: "ignore" })
        );

      yield* run("fixture", [dir]);
      const root = path.join(dir, "ltx");
      const level = path.join(root, "e1/0000");
      const seed = yield* fs.readFile(path.join(level, first));

      const image = Effect.gen(function* image() {
        const out = path.join(yield* fs.makeTempDirectoryScoped(), "image");
        const mark = (yield* run("restore", [root, out])).trim();

        return mark === "" ? mark : `${mark} ${JSON.stringify(subject(out))}`;
      });

      const whole = yield* image;
      expect(whole).toContain("original");

      for (const name of [
        "scratch.tmp",
        "0000000000000002-0000000000000001.ltx",
      ]) {
        yield* fs.writeFile(path.join(level, name), seed);
        expect(yield* image, name).toBe(whole);
        yield* fs.remove(path.join(level, name));
      }

      for (const name of ["e01", `e${2n ** 64n}`, "e+1", "e1.old", "other"]) {
        const stray = path.join(root, name);
        yield* fs.makeDirectory(path.join(stray, "0000"), { recursive: true });
        yield* fs.writeFile(path.join(stray, "0000", first), seed);
        expect(yield* image, name).toBe("");
        yield* fs.remove(stray, { recursive: true });
        expect(yield* image, name).toBe(whole);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
