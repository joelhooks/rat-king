import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { WorkStore, WorkUnavailable } from "@rat-king/work-domain";
import { Context, Effect, Exit, FileSystem, Layer, Schema } from "effect";

import {
  wipeWorkIndexStatements,
  WorkSqlRows,
  workSqlLayer,
} from "../src/work-sql.ts";
import type { WorkSql } from "../src/work-sql.ts";

const workMigrationDirectory = new URL("../migrations/", import.meta.url)
  .pathname;

export const sqliteWorkFixture = Effect.gen(function* buildSqliteWork() {
  const fs = yield* FileSystem.FileSystem;

  const database = yield* Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(":memory:")),
    (db) =>
      Effect.sync(() => {
        db.close();
      })
  );

  const migrations = (yield* fs.readDirectory(workMigrationDirectory))
    .filter((file) => file.endsWith(".sql"))
    .toSorted();

  for (const name of migrations) {
    const sql = yield* fs.readFileString(`${workMigrationDirectory}/${name}`);

    yield* Effect.sync(() => {
      database.exec(sql);
    });
  }

  const driver: WorkSql = {
    batch: (operation, statements) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          database.exec("BEGIN");
        }),
        () =>
          Effect.gen(function* runBatch() {
            for (const statement of statements) {
              yield* Effect.sync(() => {
                database.prepare(statement.sql).run(...statement.parameters);
              });
            }
          }),
        (_, exit) =>
          Effect.sync(() => {
            database.exec(Exit.isSuccess(exit) ? "COMMIT" : "ROLLBACK");
          })
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.fail(new WorkUnavailable({ cause, operation }))
        )
      ),
    query: Effect.fn("SqliteWork.query")(function* query(operation, statement) {
      const rows = yield* Effect.try({
        catch: (cause) => new WorkUnavailable({ cause, operation }),
        try: () => {
          const prepared = database.prepare(statement.sql);
          prepared.setReadBigInts(true);

          return prepared
            .all(...statement.parameters)
            .map((row) =>
              Object.fromEntries(
                Object.entries(row).map(([key, value]) => [
                  key,
                  Schema.is(Schema.BigInt)(value) ? Number(value) : value,
                ])
              )
            );
        },
      });

      return yield* Schema.decodeUnknownEffect(WorkSqlRows)(rows).pipe(
        Effect.mapError((cause) => new WorkUnavailable({ cause, operation }))
      );
    }),
  };

  const context = yield* Layer.build(workSqlLayer(Effect.succeed(driver)));
  const store = Context.get(context, WorkStore);
  const wipe = driver.batch("recordWorkspace", wipeWorkIndexStatements);

  return { database, driver, store, wipe };
}).pipe(Effect.provide(NodeServices.layer));
