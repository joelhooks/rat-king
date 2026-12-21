// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deploy-time migration path resolution must stay synchronous outside Worker runtime services.
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as Cloudflare from "@alchemy.run/cloudflare";
import { WorkUnavailable } from "@rat-king/work-domain";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Effect, Layer, Schema } from "effect";

import { WorkSqlRows, workSqlLayer } from "./work-sql.ts";
import type { WorkSql } from "./work-sql.ts";

export const workMigrationDirectory = (): string =>
  path.relative(
    process.cwd(),
    fileURLToPath(new URL("../migrations/", import.meta.url))
  );

export const D1WorkStore = workSqlLayer(
  Effect.gen(function* makeD1WorkStore() {
    const database = yield* Cloudflare.D1.Database(
      "WorkIndexDatabase",
      Effect.sync(() => ({
        migrations: workMigrationDirectory(),
      }))
    );

    const client = yield* Cloudflare.D1.QueryDatabase(database);

    const driver: WorkSql = {
      batch: Effect.fn("D1WorkStore.batch")(
        function* batch(operation, statements) {
          yield* client
            .batch(
              statements.map((statement) =>
                client.prepare(statement.sql).bind(...statement.parameters)
              )
            )
            .pipe(
              Effect.provide(RuntimeContext.phantom),
              Effect.catchCause((cause) =>
                Effect.fail(new WorkUnavailable({ cause, operation }))
              )
            );
        }
      ),
      query: Effect.fn("D1WorkStore.query")(
        function* query(operation, statement) {
          const result = yield* client
            .prepare(statement.sql)
            .bind(...statement.parameters)
            .all()
            .pipe(
              Effect.provide(RuntimeContext.phantom),
              Effect.catchCause((cause) =>
                Effect.fail(new WorkUnavailable({ cause, operation }))
              )
            );

          return yield* Schema.decodeUnknownEffect(WorkSqlRows)(
            result.results
          ).pipe(
            Effect.mapError(
              (cause) => new WorkUnavailable({ cause, operation })
            )
          );
        }
      ),
    };

    return driver;
  })
).pipe(Layer.provide(Cloudflare.D1.QueryDatabaseBinding));
