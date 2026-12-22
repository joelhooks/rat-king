import { DatabaseSync } from "node:sqlite";

import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Clock, Effect, FileSystem, Path, Schema } from "effect";

import { pendingKey, tables } from "../../apps/mailbox/src/replica.ts";
import { document, makeIdentity } from "../../tools/cf-measure/identities.ts";
import { serveLocal } from "../../tools/cf-measure/local.ts";
import { exportCell } from "./export.ts";

const classes = { AGENT: "Agent", DESK: "Desk", MAILBOX: "Mailbox" } as const;

const fixed = new Map<string, string | number>([
  ["document_revisions.kind", "base"],
  ["documents.family", 1],
  ["documents.scope_kind", "task"],
  ["record_ids.record_type", "entry"],
  ["submissions.status", "done"],
  ["tasks.abort_requested", 0],
  ["tasks.background", 1],
  ["tasks.status", "running"],
]);

const Columns = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    notnull: Schema.Int,
    pk: Schema.Int,
    type: Schema.String,
  })
);

const columnsOf = (db: DatabaseSync, table: string) =>
  Schema.decodeUnknownSync(Columns)(
    db.prepare(`PRAGMA table_info(${table})`).all()
  );

const Rows = Schema.Array(
  Schema.Struct({
    gap: Schema.Boolean,
    key: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 1 })),
    stamp: Schema.Int,
    text: Schema.String,
  })
).check(Schema.isMaxLength(8));

const use = <A>(
  file: string,
  readOnly: boolean,
  f: (db: DatabaseSync) => A
) => {
  const db = new DatabaseSync(file, { readOnly });

  try {
    return f(db);
  } finally {
    db.close();
  }
};

const cellValue = (
  table: string,
  column: (typeof Columns.Type)[number],
  row: (typeof Rows.Type)[number]
) => {
  const { name } = column;
  const given = fixed.get(`${table}.${name}`);
  const keyed = column.pk > 0;

  if (name === "singleton") {
    return 1;
  }

  if (given !== undefined) {
    return given;
  }

  if (!keyed && row.gap && column.notnull === 0) {
    return null;
  }

  if (column.type === "INTEGER") {
    return /_(?:at|ms)$/u.test(name) ? row.stamp : row.key;
  }

  return JSON.stringify(keyed ? [row.key] : [row.key, row.text]);
};

const fill = (
  file: string,
  binding: keyof typeof classes,
  recipient: string,
  rows: typeof Rows.Type
) => {
  const unique = [...new Map(rows.map((row) => [row.key, row])).values()];

  use(file, false, (db) => {
    for (const table of tables[binding]) {
      const columns = columnsOf(db, table);
      const single = columns.some((column) => column.name === "singleton");

      const insert = db.prepare(
        `INSERT INTO ${table} VALUES(${columns.map(() => "?").join(",")})`
      );

      for (const row of single ? unique.slice(0, 1) : unique) {
        insert.run(...columns.map((column) => cellValue(table, column, row)));
      }
    }

    if (binding === "MAILBOX") {
      db.prepare("INSERT INTO metadata VALUES('recipient',?)").run(recipient);
    }
  });
};

const contents = (file: string, binding: keyof typeof classes) =>
  use(file, true, (db) =>
    tables[binding].map((table) => {
      const width = columnsOf(db, table).length;

      const order = Array.from({ length: width }, (_, index) => index + 1);

      return [
        table,
        db.prepare(`SELECT * FROM ${table} ORDER BY ${order.join(",")}`).all(),
      ];
    })
  );

const digestOf = (file: string) =>
  use(file, true, (db) => {
    const [held] = db
      .prepare("SELECT name FROM sqlite_schema WHERE name='replica_head'")
      .all();

    return held === undefined
      ? undefined
      : db.prepare("SELECT digest FROM replica_head").get()?.digest;
  });

it.live.prop(
  "seeds and deltas exported from the hosted Agent, Desk and Mailbox schemas leave a standby object with exactly the source rows",
  { after: Rows, before: Rows },
  ({ after, before }) =>
    Effect.gen(function* deltas() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const storage = yield* fs.makeTempDirectoryScoped();
      const dir = yield* fs.makeTempDirectoryScoped();
      const hosted = yield* makeIdentity("did:web:cfpreview-host.test.invalid");

      const service = yield* makeIdentity(
        "did:web:cfpreview-service.test.invalid"
      );

      const origin = yield* serveLocal(
        { hosted, readers: [], service },
        JSON.stringify([document(hosted), document(service)]),
        "replica",
        storage
      );

      const name = "did:web:cfpreview-delta.test.invalid";

      const post = (route: string, objects: Record<string, string>) =>
        Effect.promise(
          fetch.bind(globalThis, `${origin}${route}`, {
            body: JSON.stringify({ name, objects, probe: "delta" }),
            method: "POST",
          })
        );

      expect((yield* post("/classes", {})).status).toBe(200);

      for (const binding of ["AGENT", "DESK", "MAILBOX"] as const) {
        const folder = path.join(storage, classes[binding]);

        const files = (yield* fs.readDirectory(folder))
          .filter((file) => file.endsWith(".sqlite"))
          .map((file) => path.join(folder, file))
          .filter((file) => digestOf(file) !== undefined);

        const [origins] = files;
        expect(files.length).toBe(1);

        const blank = path.join(dir, `${binding}.sqlite`);
        use(String(origins), true, (db) => {
          db.prepare("VACUUM INTO ?").run(blank);
        });
        use(blank, false, (db) => {
          db.exec("DROP TABLE replica_head; DROP TABLE replica_diverged");

          for (const table of tables[binding]) {
            db.exec(`DELETE FROM ${table}`);
          }

          const counted = db
            .prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'")
            .get();

          if (counted !== undefined) {
            db.exec("DELETE FROM sqlite_sequence");
          }
        });

        const seed = path.join(dir, `${binding}-seed.sqlite`);
        const next = path.join(dir, `${binding}-next.sqlite`);
        yield* fs.copyFile(blank, seed);
        yield* fs.copyFile(blank, next);
        fill(seed, binding, name, before);
        fill(next, binding, name, after);

        const target = { binding, name };

        const cuts = [
          { file: seed, previous: undefined, watermark: 3 },
          { file: next, previous: seed, watermark: 4 },
        ];

        for (const { file, previous, watermark: n } of cuts) {
          const mark = `0000000000000001:000000000000000${n}`;
          const prior = `0000000000000001:000000000000000${n - 1}`;

          const { body, head } = exportCell(
            target,
            mark,
            file,
            previous === undefined
              ? undefined
              : { file: previous, watermark: prior }
          );

          const key = pendingKey({
            ...target,
            previous: previous === undefined ? null : prior,
            watermark: mark,
          });

          const sampled = yield* Clock.currentTimeMillis;

          const result = yield* post("/", {
            [key]: JSON.stringify({ body, digest: head.digest, sampled }),
          });

          expect(result.status, `${binding} ${n}`).toBe(200);
          const live = files.find((held) => digestOf(held) === head.digest);
          expect(live).toBeDefined();
          expect(contents(String(live), binding)).toEqual(
            contents(file, binding)
          );
        }
      }
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeCrypto.layer,
        NodeHttpClient.layerUndici,
        NodeServices.layer,
      ])
    ),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);
