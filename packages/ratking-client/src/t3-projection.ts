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
  extra = "",
  joins = ""
) => `SELECT t.archived_at, t.created_at, t.deleted_at, t.updated_at, r.completed_at, r.run_id ${extra}
  FROM orchestration_v2_projection_threads t
  LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
    SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1
  ) ${joins} WHERE t.thread_id = ?`;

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

const WakeProjection = Schema.Struct({
  ...ProbeProjection.fields,
  beforeCompactionRunId: Schema.NullOr(Schema.String),
  begunCompletedAt: Schema.NullOr(Schema.String),
  begunRunId: Schema.NullOr(Schema.String),
  begunStatus: Schema.NullOr(Schema.String),
  fallbackReason: Schema.NullOr(Schema.String),
  unknownRunStatus: Schema.Literals([0, 1]),
});

const runTable = "orchestration_v2_projection_runs";

const latestWithStatus = (statuses: string) =>
  `SELECT run_id FROM ${runTable}
    WHERE thread_id = t.thread_id AND status IN (${statuses})
    ORDER BY ordinal DESC LIMIT 1`;

const compactionPrompt = (run: string, startedBy: string) => `EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages prompt
      WHERE prompt.message_id = json_extract(${run}.payload_json, '$.userMessageId') AND prompt.role = 'user'
        AND lower(trim(json_extract(prompt.payload_json, '$.text'),
          char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
            8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) = '/compact'
        AND COALESCE(json_array_length(prompt.payload_json, '$.attachments'), 0) = 0
        AND (${startedBy} OR (json_extract(prompt.payload_json, '$.idleCompaction') IS NULL
          AND json_extract(prompt.payload_json, '$.createdBy') = 'agent'
          AND json_extract(prompt.payload_json, '$.creationSource') = 'server')))`;

export const isIdleCompaction = (run: string) =>
  compactionPrompt(
    run,
    "json_extract(prompt.payload_json, '$.idleCompaction') IS NOT NULL"
  );

export const isCompactionByT3 = (run: string) =>
  compactionPrompt(
    run,
    "json_extract(prompt.payload_json, '$.idleCompaction') = 'beforeCacheExpires'"
  );

const notHidden = `NOT (candidate.status <> 'failed' AND ${isIdleCompaction("candidate")} AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items compaction
        WHERE compaction.thread_id = candidate.thread_id AND compaction.run_id = candidate.run_id
          AND compaction.type = 'compaction' AND compaction.status = 'failed'))`;

const latestNotHidden = `SELECT candidate.run_id FROM ${runTable} candidate
    WHERE candidate.thread_id = t.thread_id AND ${notHidden}
    ORDER BY candidate.ordinal DESC LIMIT 1`;

const latestBegun = `SELECT candidate.run_id FROM ${runTable} candidate
    WHERE candidate.thread_id = t.thread_id AND NOT (candidate.status = 'cancelled' AND candidate.completed_at IS NOT NULL
      AND json_extract(candidate.payload_json, '$.startedAt') IS NULL) AND ${notHidden}
    ORDER BY candidate.ordinal DESC LIMIT 1`;

const wakeSql = projectionSql(
  `,
    (${latestNotHidden}) AS beforeCompactionRunId,
    begun.run_id AS begunRunId, begun.status AS begunStatus, begun.completed_at AS begunCompletedAt,
    COALESCE(activity.status, r.status, 'idle') AS status,
    COALESCE(active.run_id, CASE WHEN activity.status = 'waiting' THEN activity.run_id END) AS activeRunId,
    (SELECT COUNT(*) FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = t.thread_id AND status = 'pending') AS pendingRequestCount,
    EXISTS (SELECT 1 FROM ${runTable} unknown_run WHERE unknown_run.thread_id = t.thread_id
      AND unknown_run.status NOT IN ('queued', 'preparing', 'starting', 'running', 'waiting',
        'completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')) AS unknownRunStatus,
    CASE
      WHEN r.status = 'queued' AND json_extract(r.payload_json, '$.queueHeld') IS 1
        THEN 'latest run is held in the queue'
      WHEN r.status = 'cancelled' AND json_extract(r.payload_json, '$.startedAt') IS NULL
        AND r.completed_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM ${runTable} earlier WHERE earlier.thread_id = t.thread_id
            AND earlier.ordinal < r.ordinal AND earlier.status <> 'queued'
            AND (earlier.completed_at IS NULL OR julianday(earlier.completed_at) >= julianday(r.completed_at))
        ) THEN 'latest run was cancelled before it started'
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items item
          CROSS JOIN ${runTable} limited ON limited.run_id = item.run_id
          WHERE item.thread_id = t.thread_id AND item.type = 'error' AND item.status = 'failed'
          AND CASE WHEN json_valid(item.payload_json) THEN
            json_extract(item.payload_json, '$.failure.class') = 'usage_limit' ELSE 0 END
          AND limited.status = 'failed' AND limited.run_id = (
            SELECT ended.run_id FROM ${runTable} ended
              WHERE ended.thread_id = t.thread_id AND ended.status <> 'queued'
              AND NOT (ended.status = 'cancelled' AND json_extract(ended.payload_json, '$.startedAt') IS NULL)
              ORDER BY ended.completed_at IS NULL DESC, ended.completed_at DESC, ended.ordinal DESC, ended.run_id DESC
              LIMIT 1)
        ) THEN 'T3 may present a different run after a usage limit'
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_threads p WHERE p.thread_id = t.thread_id
          AND CASE WHEN json_valid(p.payload_json) THEN
            json_array_length(p.payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END
        ) OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items i WHERE i.thread_id = t.thread_id
          AND i.type IN ('dynamic_tool', 'subagent') AND i.status IN ('pending', 'running', 'waiting')
          AND NOT (i.type = 'dynamic_tool' AND json_extract(i.payload_json, '$.input.persistent') IS 1)
        ) OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_subagents task JOIN ${runTable} task_run ON task_run.run_id = task.run_id
          WHERE task.thread_id = t.thread_id AND task.status IN ('completed', 'interrupted', 'failed', 'cancelled')
            AND task.completion_delivery_state IN ('pending', 'claimed') AND task.origin = 'app_owned'
            AND task_run.status <> 'rolled_back'
            AND json_extract(task_run.payload_json, '$.delegatedCompletion.disposition') = 'open'
            AND json_extract(task_run.payload_json, '$.delegatedCompletion.delivery.messageId') IS NOT NULL
        ) OR EXISTS (
        SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') pr
          WHERE json_type(pr.value, '$.watch') IS 'object'
        ) THEN 'background work may hold completion'
      WHEN ${["r", "active", "activity"].map(isIdleCompaction).join(" OR ")}
        THEN 'T3 may hide an idle compaction run'
    END AS fallbackReason`,
  `LEFT JOIN ${runTable} begun ON begun.run_id = (${latestBegun})
   LEFT JOIN ${runTable} active ON active.run_id = (${latestWithStatus("'preparing', 'starting', 'running'")})
   LEFT JOIN ${runTable} activity ON activity.run_id = (${latestWithStatus("'preparing', 'starting', 'running', 'waiting'")})`
);

export const readWakeProjection = (file: string, thread: string) =>
  read(file, thread, wakeSql, WakeProjection);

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
