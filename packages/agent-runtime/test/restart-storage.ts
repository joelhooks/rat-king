/* oxlint-disable typescript/promise-function-async -- Upstream SQLite Promise transaction adapter. */
// @effect-diagnostics nodeBuiltinImport:off asyncFunction:off -- In-memory Node database and upstream Promise boundary.
import { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import { durableSqlite } from "../src/sqlite.ts";

export const sqliteFixture = Effect.acquireRelease(
  Effect.sync(() => new DatabaseSync(":memory:")),
  (owned) =>
    Effect.sync(() => {
      owned.close();
    })
);

export const restartStorage = Effect.gen(function* restartStorage() {
  const db = yield* sqliteFixture;

  const makeExecutor = () =>
    durableSqlite({
      sql: {
        exec: (query, ...values) =>
          db
            .prepare(query)
            .all(
              ...values.map((value) =>
                value instanceof ArrayBuffer ? new Uint8Array(value) : value
              )
            ),
      },
      transaction: async (operation) => {
        db.exec("BEGIN");

        try {
          const result = await operation();
          db.exec("COMMIT");

          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    });

  return makeExecutor;
});
