import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";

import { exportCell } from "./export.ts";

const tokens = (
  file: string,
  ids: readonly string[],
  exp: SQLInputValue = 100
) => {
  const db = new DatabaseSync(file);

  try {
    db.exec(
      "CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti))"
    );
    const insert = db.prepare("INSERT INTO tokens VALUES('fixture',?,?)");

    for (const id of ids) {
      insert.run(id, exp);
    }
  } finally {
    db.close();
  }
};

it.live.prop(
  "the same logical cut has byte-identical rows and removals across physical rewrites",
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
