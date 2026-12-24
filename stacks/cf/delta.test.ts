import { DatabaseSync } from "node:sqlite";

import {
  NodeCrypto,
  NodeHttpClient,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Clock, Effect, FileSystem, Path, Schema } from "effect";

import { pendingKey, tables } from "../../apps/mailbox/src/replica.ts";
import { textDigest } from "../../packages/alchemy-nest/src/files.ts";
import { document, makeIdentity } from "../../tools/cf-measure/identities.ts";
import { prepareLocal } from "../../tools/cf-measure/local.ts";
import { exportCell } from "./export.ts";

const classes = {
  AGENT: "Agent",
  DESK: "Desk",
  ISSUER: "Issuer",
  MAILBOX: "Mailbox",
} as const;

const fixed = new Map<string, string | number>([
  ["document_revisions.kind", "base"],
  ["documents.family", 1],
  ["documents.scope_kind", "task"],
  ["name_state.seeded", 1],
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
    if (readOnly) {
      return f(db);
    }

    db.exec("BEGIN");
    const result = f(db);
    db.exec("COMMIT");

    return result;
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

  if (name === "did") {
    return `did:web:cfpreview-k${row.key}.test.invalid`;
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
  rows: typeof Rows.Type,
  names: readonly string[] = tables[binding]
) => {
  const unique = [...new Map(rows.map((row) => [row.key, row])).values()];

  use(file, false, (db) => {
    for (const table of names) {
      const columns = columnsOf(db, table);
      const single = columns.some((column) => column.name === "singleton");
      const keys = columns.filter((column) => column.pk > 0);
      const placed = keys.length === 1 && keys[0]?.type === "INTEGER";

      const slots = [
        ...(placed ? [] : ["rowid"]),
        ...columns.map((column) => `"${column.name}"`),
      ];

      const insert = db.prepare(
        `INSERT INTO ${table}(${slots.join(",")}) VALUES(${slots.map(() => "?").join(",")})`
      );

      for (const row of single ? unique.slice(0, 1) : unique) {
        insert.run(
          ...(placed ? [] : [50 - 7 * row.key]),
          ...columns.map((column) => cellValue(table, column, row))
        );
      }
    }

    if (binding === "MAILBOX") {
      db.prepare("INSERT INTO metadata VALUES('recipient',?)").run(recipient);
    }
  });
};

const contents = (file: string, names: readonly string[]) =>
  use(file, true, (db) =>
    names.map((table) => [
      table,
      db.prepare(`SELECT rowid AS place,* FROM ${table} ORDER BY rowid`).all(),
    ])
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

const setup = Effect.gen(function* standbyInputs() {
  const hosted = yield* makeIdentity("did:web:cfpreview-host.test.invalid");
  const service = yield* makeIdentity("did:web:cfpreview-service.test.invalid");
  const documents = JSON.stringify([document(hosted), document(service)]);

  return yield* prepareLocal(
    { hosted, readers: [], service },
    documents,
    "replica"
  );
}).pipe(Effect.cached, Effect.runSync);

const send = (
  url: string,
  name: string,
  objects: Record<string, string> = {}
) =>
  Effect.promise(
    fetch.bind(globalThis, url, {
      body: JSON.stringify({ name, objects, probe: "delta" }),
      headers: { connection: "close" },
      method: "POST",
    })
  );

const replayed = Effect.fn("Delta.replayed")(
  function* replayed({
    after,
    before,
  }: Record<"after" | "before", typeof Rows.Type>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const storage = yield* fs.makeTempDirectoryScoped();
    const dir = yield* fs.makeTempDirectoryScoped();
    const serve = yield* setup;
    const origin = yield* serve(storage);
    const name = "did:web:cfpreview-delta.test.invalid";

    const post = (route: string, objects: Record<string, string>) =>
      send(`${origin}${route}`, name, objects);

    expect((yield* post("/classes", {})).status).toBe(200);

    for (const binding of ["AGENT", "DESK", "ISSUER", "MAILBOX"] as const) {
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

      const target = {
        binding,
        name: binding === "ISSUER" ? "issuer" : name,
      };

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
        expect(contents(String(live), tables[binding])).toEqual(
          contents(file, tables[binding])
        );
      }
    }
  },
  Effect.scoped,
  Effect.provide([
    NodeCrypto.layer,
    NodeHttpClient.layerUndici,
    NodeServices.layer,
  ])
);

const at = (key: number, text: string) => ({
  gap: false,
  key,
  stamp: key,
  text,
});

it.live(
  "a delta that inserts, updates and deletes rows in every table of each schema leaves a standby object with exactly the source rows",
  () =>
    replayed({
      after: [at(1, "changed"), at(3, "kept"), at(4, "added")],
      before: [at(1, "first"), at(2, "dropped"), at(3, "kept")],
    }),
  60_000
);

it.live.prop(
  "seeds and deltas exported from the hosted Agent, Desk, Issuer and Mailbox schemas leave a standby object with exactly the source rows under their source row ids",
  { after: Rows, before: Rows },
  replayed,
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

const published = {
  agent_episodes:
    "CREATE TABLE agent_episodes (id INTEGER PRIMARY KEY AUTOINCREMENT,root TEXT UNIQUE NOT NULL,clean INTEGER NOT NULL)",
  agent_loop:
    "CREATE TABLE agent_loop (request_id TEXT PRIMARY KEY, value TEXT NOT NULL)",
  agent_loop_meta:
    "CREATE TABLE agent_loop_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  agent_notices:
    "CREATE TABLE agent_notices (id TEXT PRIMARY KEY, kind TEXT NOT NULL, envelope TEXT)",
  agent_threads:
    "CREATE TABLE agent_threads (request TEXT PRIMARY KEY, reply TEXT UNIQUE NOT NULL, root TEXT NOT NULL, started INTEGER NOT NULL)",
  agent_usage:
    "CREATE TABLE agent_usage (day INTEGER PRIMARY KEY, requests INTEGER NOT NULL)",
};

const Lazy = Schema.Literals([
  "agent_episodes",
  "agent_loop",
  "agent_loop_meta",
  "agent_notices",
  "agent_threads",
  "agent_usage",
]);

const definitions = (file: string) =>
  use(file, true, (db) =>
    Object.fromEntries(
      Lazy.literals.map((table) => [
        table,
        db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(table)
          ?.sql,
      ])
    )
  );

it.live.prop(
  "a hosted Agent opens a database written by the published release, keeps every row and adds only the tables it lacks",
  { existing: Schema.Array(Lazy), rows: Rows },
  ({ existing, rows }) =>
    Effect.gen(function* reopened() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const storage = yield* fs.makeTempDirectoryScoped();
      const serve = yield* setup;
      const name = "did:web:cfpreview-reopened.test.invalid";
      const kept = [...new Set(existing)];

      const open = Effect.scoped(
        Effect.gen(function* openAgent() {
          const response = yield* send(
            `${yield* serve(storage)}/inspect`,
            name,
            {
              "inspect/01234567-89ab-cdef-0123-456789abcdef": JSON.stringify({
                binding: "AGENT",
                name,
              }),
            }
          );

          expect(
            yield* Effect.promise(response.json.bind(response))
          ).toMatchObject({ binding: "AGENT", diverged: false, name });
        })
      );

      yield* open;
      const folder = path.join(storage, "Agent");

      const [found, ...others] = (yield* fs.readDirectory(folder)).filter(
        (entry) => entry.endsWith(".sqlite") && entry !== "metadata.sqlite"
      );

      expect(others).toEqual([]);
      const file = path.join(folder, String(found));
      expect(definitions(file)).toEqual(published);
      use(file, false, (db) => {
        for (const table of Lazy.literals) {
          db.exec(`DROP TABLE ${table}`);
        }

        for (const table of kept) {
          db.exec(published[table]);
        }
      });
      fill(file, "AGENT", name, rows, kept);

      const durable = tables.AGENT.filter(
        (table) => !Lazy.literals.some((lazy) => lazy === table)
      );

      const before = contents(file, [...kept, ...durable]);
      yield* open;
      expect(contents(file, [...kept, ...durable])).toEqual(before);
      expect(definitions(file)).toEqual(published);
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeCrypto.layer,
        NodeHttpClient.layerUndici,
        NodeServices.layer,
      ])
    ),
  { arbitrary: { runs: 4 }, timeout: 120_000 }
);

const Standing = Schema.Struct({
  diverged: Schema.Boolean,
  watermark: Schema.NullOr(Schema.String),
});

it.live.prop(
  "a mailbox opened before its cold seed was published takes the seed on its next cut or inspection, even after a rehearsal opened it",
  { suffix: Schema.Int.check(Schema.isBetween({ maximum: 999, minimum: 1 })) },
  ({ suffix }) =>
    Effect.gen(function* late() {
      const fs = yield* FileSystem.FileSystem;
      const serve = yield* setup;
      const origin = yield* serve(yield* fs.makeTempDirectoryScoped());

      for (const [index, query] of [
        "",
        "rehearsed",
        "delta",
        "rehearsed&delta",
      ].entries()) {
        const response = yield* send(
          `${origin}/late?${query}`,
          `did:web:cfpreview-late-${suffix}-${index}.test.invalid`
        );

        expect(
          yield* Schema.decodeUnknownEffect(
            Schema.Struct({ after: Standing, before: Standing })
          )(yield* Effect.promise(response.json.bind(response)))
        ).toEqual({
          after: {
            diverged: false,
            watermark: `0000000000000001:000000000000000${query.includes("delta") ? 2 : 1}`,
          },
          before: { diverged: false, watermark: null },
        });
      }
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeCrypto.layer,
        NodeHttpClient.layerUndici,
        NodeServices.layer,
      ])
    ),
  { arbitrary: { runs: 2 }, timeout: 60_000 }
);

const Bodies = Schema.Struct({ delta: Schema.String, reseed: Schema.String });

const Inspected = Schema.Struct({
  diverged: Schema.optional(Schema.Boolean),
  failed: Schema.optional(Schema.String),
  watermark: Schema.optional(Schema.NullOr(Schema.String)),
});

it.live.prop(
  "a mailbox whose cold seed no longer fits this release says so, and a reseed repairs it with or without earlier cuts queued, but a rehearsal still refuses to open it",
  {
    fault: Schema.Literals(["column", "table"]),
    queued: Schema.Boolean,
    suffix: Schema.Int.check(Schema.isBetween({ maximum: 999, minimum: 1 })),
  },
  ({ fault, queued, suffix }) =>
    Effect.gen(function* staleSeed() {
      const fs = yield* FileSystem.FileSystem;
      const serve = yield* setup;
      const origin = yield* serve(yield* fs.makeTempDirectoryScoped());
      const maker = "did:web:cfpreview-maker.test.invalid";

      const call = (
        route: string,
        name: string,
        objects: Record<string, string> = {}
      ) =>
        Effect.promise(
          fetch.bind(globalThis, `${origin}${route}`, {
            body: JSON.stringify({ name, objects, probe: "reseeded" }),
            method: "POST",
          })
        );

      const answered = yield* call("/bodies", maker);

      const made = yield* Schema.decodeUnknownEffect(Bodies)(
        yield* Effect.promise(answered.json.bind(answered))
      );

      for (const kind of ["stale", "stale-activated"]) {
        const name = `did:web:cfpreview-${kind}-${fault}-${suffix}.test.invalid`;
        const cell = { binding: "MAILBOX", name } as const;

        const inspected = Effect.gen(function* inspectedCell() {
          const answer = yield* call("/inspect", name, {
            "inspect/01234567-89ab-cdef-0123-456789abcdef":
              JSON.stringify(cell),
          });

          return yield* Schema.decodeUnknownEffect(Inspected)(
            yield* Effect.promise(answer.json.bind(answer))
          );
        });

        const sampled = yield* Clock.currentTimeMillis;

        const enveloped = (
          text: string,
          previous: string | null,
          watermark: string
        ) => {
          const body = text.replaceAll(maker, name);

          return {
            [pendingKey({ ...cell, previous, watermark })]: JSON.stringify({
              body,
              digest: textDigest(body),
              sampled,
            }),
          };
        };

        const delta = enveloped(
          made.delta,
          "0000000000000001:0000000000000001",
          "0000000000000001:0000000000000002"
        );

        const reseeded = "0000000000000001:0000000000000003";

        const reseed = enveloped(made.reseed, null, reseeded);
        const all = queued ? { ...delta, ...reseed } : reseed;

        const first = yield* inspected;

        if (kind === "stale") {
          expect(first).toEqual({ failed: "COLD_RESTORE_FAILED" });
          expect((yield* call("/", name, delta)).status).toBe(409);

          const repaired = yield* call("/", name, all);
          expect(repaired.status).toBe(200);
          expect(
            yield* Effect.promise(repaired.json.bind(repaired))
          ).toMatchObject({ applied: 1, failed: 0 });
          expect(yield* inspected).toEqual({
            diverged: false,
            watermark: reseeded,
          });

          const opened = yield* call("/open", name);
          expect(yield* Effect.promise(opened.json.bind(opened))).toBe(
            "reseeded"
          );
        } else {
          expect(first.failed).toBeDefined();
          expect((yield* call("/", name, all)).status).toBe(409);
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
  { arbitrary: { runs: 4 }, timeout: 120_000 }
);
