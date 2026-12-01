import { DatabaseSync } from "node:sqlite";

import { Config, Effect, Schema } from "effect";

export class T3ProjectionError extends Schema.TaggedError<T3ProjectionError>()(
  "T3ProjectionError",
  { reason: Schema.String }
) {}

export const Projection = Schema.Struct({
  archived_at: Schema.NullOr(Schema.String),
  completed_at: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  deleted_at: Schema.NullOr(Schema.String),
  run_id: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
});

export const t3Base = Effect.gen(function* t3Base() {
  const home = yield* Config.NonEmptyString("HOME");

  return yield* Config.NonEmptyString("T3CODE_HOME").pipe(
    Config.withDefault(`${home}/.t3`)
  );
});

export const projectionFile = (base: string) =>
  `${base}/userdata/statev2.sqlite`;

const unavailable = () =>
  new T3ProjectionError({ reason: "T3 projection is unavailable" });

export const readProjection = (file: string, thread: string) =>
  Effect.try({
    catch: unavailable,
    try: () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return db
          .prepare(`SELECT t.archived_at, t.created_at, t.deleted_at, t.updated_at, r.completed_at, r.run_id
        FROM orchestration_v2_projection_threads t
        LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
          SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1
        ) WHERE t.thread_id = ?`)
          .get(thread);
      } finally {
        db.close();
      }
    },
  }).pipe(
    Effect.flatMap((row) =>
      row === undefined
        ? Effect.succeed(row)
        : Schema.decodeUnknownEffect(Projection)(row).pipe(
            Effect.mapError(unavailable)
          )
    )
  );
