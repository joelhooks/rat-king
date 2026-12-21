import type { Query } from "@alchemy.run/domain";
import { Effect, Layer, Predicate, Ref } from "effect";

import { foldPr } from "./pr-disposition.ts";
import type { PrId, PrRecord } from "./pr-disposition.ts";
import { InvalidWorkCursor } from "./records.ts";
import type {
  OrphanedWorkspace,
  OrphanedWorkspacesInput,
  UntriagedPr,
} from "./work-store.ts";
import { WorkStore } from "./work-store.ts";
import { foldWorkspace } from "./workspace.ts";
import type { WorkspaceId, WorkspaceRecord } from "./workspace.ts";

interface Folded<A> {
  readonly seq: number;
  readonly record: A | null;
}

interface Tables {
  readonly prs: ReadonlyMap<PrId, Folded<PrRecord>>;
  readonly workspaces: ReadonlyMap<WorkspaceId, Folded<WorkspaceRecord>>;
}

const applyRows = <K, A, E>(
  table: ReadonlyMap<K, Folded<A>>,
  rows: readonly { readonly key: K; readonly seq: number; readonly event: E }[],
  fold: (record: A | null, event: E) => A | null
) => {
  const next = new Map(table);

  for (const { event, key, seq } of rows) {
    const current = next.get(key) ?? { record: null, seq: 0 };

    if (seq > current.seq) {
      next.set(key, { record: fold(current.record, event), seq });
    }
  }

  return next;
};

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

export const WorkMemory = Layer.effect(
  WorkStore,
  Effect.gen(function* buildWorkMemory() {
    const tables = yield* Ref.make<Tables>({
      prs: new Map(),
      workspaces: new Map(),
    });

    return WorkStore.of({
      orphanedWorkspaces: Effect.fn("WorkMemory.orphanedWorkspaces")(
        function* orphanedWorkspaces(input, page) {
          const { workspaces } = yield* Ref.get(tables);

          const sorted = [...workspaces.entries()]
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
      recordPr: (rows) =>
        Ref.update(tables, (current) => ({
          ...current,
          prs: applyRows(
            current.prs,
            rows.map(({ event, pr, seq }) => ({ event, key: pr, seq })),
            foldPr
          ),
        })),
      recordWorkspace: (rows) =>
        Ref.update(tables, (current) => ({
          ...current,
          workspaces: applyRows(
            current.workspaces,
            rows.map(({ event, seq, workspace }) => ({
              event,
              key: workspace,
              seq,
            })),
            foldWorkspace
          ),
        })),
      untriagedPrs: Effect.fn("WorkMemory.untriagedPrs")(function* untriagedPrs(
        { repo },
        page
      ) {
        const { prs } = yield* Ref.get(tables);

        const sorted = [...prs.entries()]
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
