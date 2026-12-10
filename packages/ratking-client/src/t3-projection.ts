import { DatabaseSync } from "node:sqlite";

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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

const projectionSql = (
  extra = ""
) => `SELECT t.archived_at, t.created_at, t.deleted_at, t.updated_at, r.completed_at, r.run_id ${extra}
  FROM orchestration_v2_projection_threads t
  LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
    SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1
  ) WHERE t.thread_id = ?`;

const ProbeProjection = Schema.Struct({
  ...Projection.fields,
  activeRunId: Schema.NullOr(Schema.String),
  pendingRequestCount: Schema.Int,
  status: Schema.String,
});

const read = <S extends Schema.ConstraintDecoder<unknown>>(
  file: string,
  thread: string,
  sql: string,
  schema: S
) =>
  Effect.try({
    catch: unavailable,
    try: () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        return db.prepare(sql).get(thread);
      } finally {
        db.close();
      }
    },
  }).pipe(
    Effect.flatMap((row) =>
      row === undefined
        ? Effect.succeed(row)
        : Schema.decodeUnknownEffect(schema)(row).pipe(
            Effect.mapError(unavailable)
          )
    )
  );

export const readProjection = (file: string, thread: string) =>
  read(file, thread, projectionSql(), Projection);

export const readProbeProjection = (file: string, thread: string) =>
  read(
    file,
    thread,
    projectionSql(`,
    COALESCE(r.status, 'idle') AS status,
    (SELECT run_id FROM orchestration_v2_projection_runs
      WHERE thread_id = t.thread_id AND status NOT IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back') LIMIT 1) AS activeRunId,
    (SELECT COUNT(*) FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = t.thread_id AND status = 'pending') AS pendingRequestCount`),
    ProbeProjection
  );
