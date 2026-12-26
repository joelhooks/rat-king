import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";

import { tables } from "../../apps/mailbox/src/replica.ts";
import { exportCell } from "./export.ts";

const tokens = (
  file: string,
  ids: readonly string[],
  exp: SQLInputValue = 100
) => {
  const db = new DatabaseSync(file);

  try {
    db.exec(
      "CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti)); CREATE TABLE tokens_by_expiry (place INTEGER PRIMARY KEY,issuer TEXT NOT NULL,jti TEXT NOT NULL)"
    );

    const insert = db.prepare(
      "INSERT INTO tokens(rowid,issuer,jti,exp) VALUES(?,'fixture',?,?)"
    );

    const places = ids.toSorted();

    for (const id of ids) {
      insert.run(places.indexOf(id) + 1, id, exp);
    }
  } finally {
    db.close();
  }
};

it.live.prop(
  "the same rows under the same row ids export byte-identical rows and removals, in whatever order they were written",
  { suffix: Schema.String },
  ({ suffix }) =>
    Effect.gen(function* deterministic() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const outputs = [];

      for (const reverse of [false, true]) {
        const file = path.join(dir, `next-${reverse}`);
        const prior = path.join(dir, `prior-${reverse}`);
        const ids = [`x-${suffix}`, `z-${suffix}`, `a-${suffix}`];
        const order = reverse ? ids.toReversed() : ids;
        tokens(file, order);
        tokens(
          prior,
          order.map((id) => `deleted-${id}`)
        );
        outputs.push(
          exportCell(
            {
              binding: "AUTH_TOKENS",
              name: "did:web:cfpreview-test.test.invalid",
            },
            "0000000000000001:0000000000000002",
            file,
            { file: prior, watermark: "0000000000000001:0000000000000001" }
          )
        );
      }

      expect(outputs[1]).toEqual(outputs[0]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

it.live.prop(
  "a value the replica cannot carry exactly stops the export instead of being rounded or dropped",
  {
    beyond: Schema.Int.check(
      Schema.isBetween({ maximum: 1_000_000, minimum: 1 })
    ),
    kind: Schema.Literals(["real", "blob", "integer"]),
    removed: Schema.Boolean,
  },
  ({ beyond, kind, removed }) =>
    Effect.gen(function* refusals() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const plain = path.join(dir, "plain");
      const odd = path.join(dir, "odd");

      const value = {
        blob: new Uint8Array([beyond % 256]),
        integer: BigInt(Number.MAX_SAFE_INTEGER) + BigInt(beyond),
        real: beyond + 0.5,
      }[kind];

      tokens(plain, ["same"]);
      tokens(odd, ["same", "odd"], value);

      const cell = {
        binding: "AUTH_TOKENS",
        name: "did:web:cfpreview-test.test.invalid",
      } as const;

      const cut = (file: string, base?: string) =>
        exportCell(
          cell,
          "0000000000000001:0000000000000002",
          file,
          base === undefined
            ? undefined
            : { file: base, watermark: "0000000000000001:0000000000000001" }
        );

      expect(cut(plain, plain).head.name).toBe(cell.name);
      expect(() => (removed ? cut(plain, odd) : cut(odd, plain))).toThrow();
      expect(() => cut(odd)).toThrow();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

const wal = (file: string, statements: readonly string[]) => {
  const db = new DatabaseSync(file);

  try {
    db.exec("PRAGMA journal_mode=WAL");

    for (const statement of statements) {
      db.exec(statement);
    }
  } finally {
    db.close();
  }
};

it.live.prop(
  "celld's two control tables are left out of the export, any other extra table refuses it, and reading an image leaves no file beside it",
  {
    extra: Schema.String.check(Schema.isPattern(/^[a-z]{1,8}$/u)),
    prefix: Schema.Literals([
      "",
      "litestream_",
      "_litestream_",
      "_litestream_seq_",
    ]),
  },
  ({ extra, prefix }) =>
    Effect.gen(function* controls() {
      const name = `${prefix}${extra}`;

      const known = new Set([
        "_litestream_seq",
        "_litestream_lock",
        "tokens",
        "tokens_by_expiry",
      ]);

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const plain = path.join(dir, "plain");
      const celld = path.join(dir, "celld");
      const odd = path.join(dir, "odd");

      const rows = [
        "CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti))",
        "CREATE TABLE tokens_by_expiry (place INTEGER PRIMARY KEY,issuer TEXT NOT NULL,jti TEXT NOT NULL)",
        "INSERT INTO tokens VALUES('fixture','same',100)",
      ];

      const control = [
        "CREATE TABLE _litestream_seq (id INTEGER PRIMARY KEY, seq INTEGER)",
        "CREATE TABLE _litestream_lock (id INTEGER)",
        "INSERT INTO _litestream_seq VALUES(1,7)",
      ];

      wal(plain, rows);
      wal(celld, [...control, ...rows]);
      wal(odd, [
        ...control,
        ...rows,
        ...(known.has(name) ? [] : [`CREATE TABLE "${name}" (id INTEGER)`]),
      ]);

      const cut = (file: string) =>
        exportCell(
          {
            binding: "AUTH_TOKENS",
            name: "did:web:cfpreview-test.test.invalid",
          },
          "0000000000000001:0000000000000002",
          file,
          { file: plain, watermark: "0000000000000001:0000000000000001" }
        );

      expect(cut(celld)).toEqual(cut(plain));

      if (!known.has(name)) {
        expect(() => cut(odd)).toThrow(
          expect.objectContaining({ reason: "Unexpected tables" })
        );
      }

      expect((yield* fs.readDirectory(dir)).toSorted()).toEqual([
        "celld",
        "odd",
        "plain",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 30 } }
);

it.live.prop(
  "a table that has handed out an id above its highest row is refused, whichever table it is",
  {
    binding: Schema.Literals(["AGENT", "MAILBOX", "AUTH_TOKENS"]),
    count: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 2 })),
    pick: Schema.Int.check(Schema.isBetween({ maximum: 99, minimum: 0 })),
    removed: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 1 })),
  },
  ({ binding, count, pick, removed }) =>
    Effect.gen(function* sequences() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fs.makeTempDirectoryScoped(), "image");
      const names = tables[binding];
      const target = names[pick % names.length];

      wal(file, [
        ...names.map((name) =>
          name === target
            ? `CREATE TABLE ${name} (id INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT,value TEXT)`
            : `CREATE TABLE ${name} (key TEXT PRIMARY KEY,value TEXT)`
        ),
        ...(binding === "MAILBOX"
          ? [
              "INSERT INTO metadata(key,value) VALUES('recipient','did:web:cfpreview-test.test.invalid')",
            ]
          : []),
        ...Array.from(
          { length: count },
          (_, index) => `INSERT INTO ${target}(key) VALUES('${index}')`
        ),
        `DELETE FROM ${target} WHERE id=(SELECT max(id) FROM ${target}) AND ${removed}=${count}`,
        `DELETE FROM ${target} WHERE key='${removed - 1}'`,
      ]);

      const cut = () =>
        exportCell(
          { binding, name: "did:web:cfpreview-test.test.invalid" },
          "0000000000000001:0000000000000002",
          file
        );

      if (removed === count) {
        expect(cut).toThrow(
          expect.objectContaining({
            reason: "Unrepresented sequence high water",
          })
        );
      } else {
        expect(cut().head.binding).toBe(binding);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 60 } }
);
