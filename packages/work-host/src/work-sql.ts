import type { Query } from "@alchemy.run/domain";
import {
  foldPr,
  foldWorkspace,
  InvalidWorkCursor,
  PrDispositionRecorded,
  PrId,
  TranscriptRescued,
  WorkspaceAllocated,
  WorkspaceHarvested,
  WorkspaceId,
  WorkspaceOrphaned,
  WorkspaceRetired,
  WorkStore,
  WorkUnavailable,
} from "@rat-king/work-domain";
import type {
  OrphanedWorkspace,
  OrphanedWorkspacesInput,
  PrRecord,
  UntriagedPr,
  WorkspaceRecord,
} from "@rat-king/work-domain";
import { Effect, Layer, Predicate, Schema } from "effect";

export type SqlParameter = string | number | null;

export interface SqlStatement {
  readonly parameters: readonly SqlParameter[];
  readonly sql: string;
}

export const WorkSqlRow = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Null])
);

export const WorkSqlRows = Schema.Array(WorkSqlRow);

export interface WorkSql {
  readonly batch: (
    operation: "recordWorkspace" | "recordPr",
    statements: readonly SqlStatement[]
  ) => Effect.Effect<void, WorkUnavailable>;
  readonly query: (
    operation: "orphanedWorkspaces" | "untriagedPrs",
    statement: SqlStatement
  ) => Effect.Effect<readonly (typeof WorkSqlRow.Type)[], WorkUnavailable>;
}

const WorkspaceEventUnion = Schema.Union([
  WorkspaceAllocated,
  WorkspaceHarvested,
  TranscriptRescued,
  WorkspaceRetired,
  WorkspaceOrphaned,
]);

const WorkspaceEventJson = Schema.fromJsonString(WorkspaceEventUnion);

const PrEventJson = Schema.fromJsonString(PrDispositionRecorded);

const encodeWorkspaceEvent = Schema.encodeEffect(WorkspaceEventJson);

const decodeWorkspaceEvent = Schema.decodeUnknownEffect(WorkspaceEventJson);

const encodePrEvent = Schema.encodeEffect(PrEventJson);

const decodePrEvent = Schema.decodeUnknownEffect(PrEventJson);

const StoredWorkspaceRow = Schema.Struct({
  event_json: Schema.NonEmptyString,
  seq: Schema.Finite,
  stream: Schema.NonEmptyString,
  workspace_id: Schema.NonEmptyString,
});

const StoredPrRow = Schema.Struct({
  event_json: Schema.NonEmptyString,
  pr_id: Schema.NonEmptyString,
  seq: Schema.Finite,
  stream: Schema.NonEmptyString,
});

const positionId = (stream: string, seq: number): string =>
  `${stream}:${String(seq)}`;

const pageOf = <A>(
  sorted: readonly A[],
  cursorOf: (entry: A) => string,
  { after, take }: Query.PageRequest
) => {
  const start =
    after === undefined
      ? 0
      : sorted.findIndex((entry) => cursorOf(entry) === after) + 1;

  if (start === 0 && after !== undefined) {
    return Effect.fail(new InvalidWorkCursor({}));
  }

  const entries = sorted.slice(start, start + take);
  const last = entries.at(-1);

  return Effect.succeed({
    cursor:
      last === undefined || start + take >= sorted.length
        ? null
        : cursorOf(last),
    entries,
  });
};

const isOrphaned = (
  { olderThan, repo }: OrphanedWorkspacesInput,
  workspace: WorkspaceRecord
) =>
  workspace.retired === null &&
  (repo === null || workspace.repo === repo) &&
  (workspace.orphaned !== null || workspace.touchedAt <= olderThan);

const workspaceCursor = ({ id, workspace }: OrphanedWorkspace) =>
  `${workspace.touchedAt}|${id}`;

const prCursor = ({ id }: UntriagedPr) => id;

export const wipeWorkIndexStatements: readonly SqlStatement[] = [
  { parameters: [], sql: "DELETE FROM work_workspace_events" },
  { parameters: [], sql: "DELETE FROM work_pr_events" },
];

export const workSqlLayer = <R>(makeDriver: Effect.Effect<WorkSql, never, R>) =>
  Layer.effect(
    WorkStore,
    Effect.gen(function* buildWorkSqlStore() {
      const driver = yield* makeDriver;

      return WorkStore.of({
        orphanedWorkspaces: Effect.fn("WorkSql.orphanedWorkspaces")(
          function* orphanedWorkspaces(input, page) {
            const rawRows = yield* driver.query("orphanedWorkspaces", {
              parameters: [],
              sql: "SELECT workspace_id, stream, seq, event_json FROM work_workspace_events ORDER BY seq ASC, id ASC",
            });

            const folded = new Map<
              WorkspaceId,
              { record: WorkspaceRecord | null; seq: number }
            >();

            for (const raw of rawRows) {
              const stored = yield* Schema.decodeUnknownEffect(
                StoredWorkspaceRow
              )(raw).pipe(
                Effect.mapError(
                  (cause) =>
                    new WorkUnavailable({
                      cause,
                      operation: "orphanedWorkspaces",
                    })
                )
              );

              const event = yield* decodeWorkspaceEvent(stored.event_json).pipe(
                Effect.mapError(
                  (cause) =>
                    new WorkUnavailable({
                      cause,
                      operation: "orphanedWorkspaces",
                    })
                )
              );

              const id = WorkspaceId.make(stored.workspace_id);
              const current = folded.get(id) ?? { record: null, seq: 0 };

              if (stored.seq > current.seq) {
                folded.set(id, {
                  record: foldWorkspace(current.record, event),
                  seq: stored.seq,
                });
              }
            }

            const sorted = [...folded.entries()]
              .flatMap(([id, { record }]): OrphanedWorkspace[] =>
                record !== null && isOrphaned(input, record)
                  ? [{ id, workspace: record }]
                  : []
              )
              .toSorted(
                (left, right) =>
                  left.workspace.touchedAt - right.workspace.touchedAt ||
                  left.id.localeCompare(right.id)
              );

            return yield* pageOf(sorted, workspaceCursor, page);
          }
        ),
        recordPr: Effect.fn("WorkSql.recordPr")(function* recordPr(rows) {
          if (rows.length === 0) {
            return;
          }

          const statements: SqlStatement[] = [];

          for (const row of rows) {
            const eventJson = yield* encodePrEvent(row.event).pipe(
              Effect.mapError(
                (cause) => new WorkUnavailable({ cause, operation: "recordPr" })
              )
            );

            statements.push({
              parameters: [
                positionId(row.stream, row.seq),
                row.pr,
                row.stream,
                row.seq,
                eventJson,
              ],
              sql: "INSERT OR IGNORE INTO work_pr_events (id, pr_id, stream, seq, event_json) VALUES (?, ?, ?, ?, ?)",
            });
          }

          yield* driver.batch("recordPr", statements);
        }),
        recordWorkspace: Effect.fn("WorkSql.recordWorkspace")(
          function* recordWorkspace(rows) {
            if (rows.length === 0) {
              return;
            }

            const statements: SqlStatement[] = [];

            for (const row of rows) {
              const eventJson = yield* encodeWorkspaceEvent(row.event).pipe(
                Effect.mapError(
                  (cause) =>
                    new WorkUnavailable({
                      cause,
                      operation: "recordWorkspace",
                    })
                )
              );

              statements.push({
                parameters: [
                  positionId(row.stream, row.seq),
                  row.workspace,
                  row.stream,
                  row.seq,
                  eventJson,
                ],
                sql: "INSERT OR IGNORE INTO work_workspace_events (id, workspace_id, stream, seq, event_json) VALUES (?, ?, ?, ?, ?)",
              });
            }

            yield* driver.batch("recordWorkspace", statements);
          }
        ),
        untriagedPrs: Effect.fn("WorkSql.untriagedPrs")(function* untriagedPrs(
          { repo },
          page
        ) {
          const rawRows = yield* driver.query("untriagedPrs", {
            parameters: [],
            sql: "SELECT pr_id, stream, seq, event_json FROM work_pr_events ORDER BY seq ASC, id ASC",
          });

          const folded = new Map<
            PrId,
            { record: PrRecord | null; seq: number }
          >();

          for (const raw of rawRows) {
            const stored = yield* Schema.decodeUnknownEffect(StoredPrRow)(
              raw
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new WorkUnavailable({ cause, operation: "untriagedPrs" })
              )
            );

            const event = yield* decodePrEvent(stored.event_json).pipe(
              Effect.mapError(
                (cause) =>
                  new WorkUnavailable({ cause, operation: "untriagedPrs" })
              )
            );

            const id = PrId.make(stored.pr_id);
            const current = folded.get(id) ?? { record: null, seq: 0 };

            if (stored.seq > current.seq) {
              folded.set(id, {
                record: foldPr(current.record, event),
                seq: stored.seq,
              });
            }
          }

          const sorted = [...folded.entries()]
            .flatMap(([id, { record }]): UntriagedPr[] =>
              record !== null &&
              record.repo === repo &&
              Predicate.isTagged(record.disposition, "open-needs-triage")
                ? [
                    {
                      actor: record.actor,
                      at: record.at,
                      headSha: record.headSha,
                      id,
                      number: record.number,
                      repo: record.repo,
                    },
                  ]
                : []
            )
            .toSorted((left, right) => left.number - right.number);

          return yield* pageOf(sorted, prCursor, page);
        }),
      });
    })
  );
