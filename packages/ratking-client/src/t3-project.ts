import { DatabaseSync } from "node:sqlite";

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const Workspace = Schema.Struct({ workspace_root: Schema.NonEmptyString });

const queries = [
  `SELECT p.workspace_root FROM orchestration_v2_projection_threads t
   JOIN projection_projects p ON p.project_id = t.project_id
   WHERE t.thread_id = ? AND t.deleted_at IS NULL AND p.deleted_at IS NULL`,
  `SELECT p.workspace_root FROM projection_threads t
   JOIN projection_projects p ON p.project_id = t.project_id
   WHERE t.thread_id = ? AND t.deleted_at IS NULL AND p.deleted_at IS NULL`,
];

const queryWorkspace = (db: DatabaseSync, query: string, thread: string) =>
  Effect.try(() => db.prepare(query).get(thread)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Workspace)),
    Effect.option
  );

export const threadWorkspace = Effect.fn("T3.threadWorkspace")(
  function* threadWorkspace(thread: string) {
    const path = yield* Path.Path;
    const home = yield* Config.String("HOME");
    const configured = yield* Config.option(Config.String("T3CODE_HOME"));

    const base = Option.getOrElse(
      configured.pipe(
        Option.map((value) => value.trim()),
        Option.filter((value) => value !== "")
      ),
      () => path.join(home, ".t3")
    );

    const file = path.join(base, "userdata", "statev2.sqlite");

    return yield* Effect.acquireUseRelease(
      Effect.try(() => new DatabaseSync(file, { readOnly: true })),
      (db) =>
        Effect.gen(function* findWorkspace() {
          for (const query of queries) {
            const row = yield* queryWorkspace(db, query, thread);

            if (
              Option.isSome(row) &&
              path.isAbsolute(row.value.workspace_root)
            ) {
              return Option.some(row.value.workspace_root);
            }
          }

          return Option.none<string>();
        }),
      (db) =>
        Effect.sync(() => {
          db.close();
        })
    ).pipe(Effect.catch(() => Effect.succeed(Option.none<string>())));
  }
);
