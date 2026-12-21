import { make } from "@alchemy.run/domain/InMemory";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Layer, Match, Result, Schema } from "effect";
import { assert, expect } from "vitest";

import {
  AllocateWorkspace,
  Branch,
  FlagOrphaned,
  GitSha,
  Host,
  MarkHarvested,
  MarkTranscriptRescued,
  RetireWorkspace,
  Work,
  workHandlers,
  WorkMemory,
  WorkspacePath,
  WorkspaceReceipt,
  workspaceIdForSlug,
  WorkStore,
} from "../src/work.ts";
import type { OrphanedWorkspace, UnsafeReason } from "../src/work.ts";
import { owners, repo } from "./fixtures.ts";

const WorkspaceIndex = Schema.Literals([0, 1, 2]);

const Command = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("allocate"),
    same: Schema.Boolean,
    workspace: WorkspaceIndex,
  }),
  Schema.Struct({
    dirty: Schema.Boolean,
    op: Schema.Literal("harvest"),
    unpushed: Schema.Literals([0, 2]),
    workspace: WorkspaceIndex,
  }),
  Schema.Struct({ op: Schema.Literal("rescue"), workspace: WorkspaceIndex }),
  Schema.Struct({ op: Schema.Literal("orphan"), workspace: WorkspaceIndex }),
  Schema.Struct({
    dirty: Schema.Boolean,
    force: Schema.Boolean,
    op: Schema.Literal("retire"),
    unpushed: Schema.Literals([0, 1]),
    workspace: WorkspaceIndex,
  }),
]);

type WorkspaceCommand = typeof Command.Type;

const Advance = Schema.Struct({
  minutes: Schema.Literals([1, 5, 30]),
  op: Schema.Literal("advance"),
});

const History = Schema.Array(Schema.Union([Command, Advance])).check(
  Schema.isMinLength(16),
  Schema.isMaxLength(48)
);

const OlderThan = Schema.Int.check(
  Schema.isBetween({ maximum: 600, minimum: 0 })
);

interface ModelWorkspace {
  readonly harvested: boolean;
  readonly orphaned: boolean;
  readonly rescued: boolean;
  readonly retired: boolean;
  readonly touchedAt: number;
}

type Outcome =
  | {
      readonly kind: "refused";
      readonly tag: string;
      readonly reasons?: readonly UnsafeReason[];
    }
  | { readonly kind: "unchanged" }
  | {
      readonly kind: "recorded";
      readonly next: Omit<ModelWorkspace, "touchedAt">;
      readonly overridden?: readonly UnsafeReason[];
    };

const minute = 60_000;

const idOf = (index: number) => workspaceIdForSlug(repo, `slug-${index}`);

const headSha = GitSha.make("c".repeat(40));

const proof = {
  proof: "harvested branch copy verified by sha",
  reason: "operator accepted",
};

const fresh = {
  harvested: false,
  orphaned: false,
  rescued: false,
  retired: false,
};

const refused = (tag: string): Outcome => ({ kind: "refused", tag });

const unchanged: Outcome = { kind: "unchanged" };

const retirementOf = (
  step: Extract<WorkspaceCommand, { readonly op: "retire" }>,
  current: ModelWorkspace
): Outcome => {
  const reasons: UnsafeReason[] = [
    ...(step.dirty ? (["dirty"] as const) : []),
    ...(step.unpushed > 0 ? (["unpushed"] as const) : []),
    ...(current.harvested ? [] : (["unharvested"] as const)),
    ...(current.rescued ? [] : (["unrescued"] as const)),
  ];

  if (current.retired) {
    return unchanged;
  }

  return reasons.length > 0 && !step.force
    ? { kind: "refused", reasons, tag: "WorkspaceUnsafe" }
    : {
        kind: "recorded",
        next: { ...current, retired: true },
        overridden: reasons,
      };
};

const outcomeOf = (
  step: WorkspaceCommand,
  current: ModelWorkspace | undefined
): Outcome => {
  if (step.op === "allocate") {
    if (current === undefined) {
      return { kind: "recorded", next: fresh };
    }

    return step.same ? unchanged : refused("WorkspaceExists");
  }

  if (current === undefined) {
    return refused("UnknownWorkspace");
  }

  if (step.op === "retire") {
    return retirementOf(step, current);
  }

  if (current.retired) {
    return refused("WorkspaceClosed");
  }

  if (step.op === "rescue" && !current.harvested) {
    return refused("WorkspaceNotHarvested");
  }

  if (step.op === "orphan" && current.orphaned) {
    return unchanged;
  }

  return {
    kind: "recorded",
    next: {
      ...current,
      harvested: current.harvested || step.op === "harvest",
      orphaned: current.orphaned || step.op === "orphan",
      rescued: current.rescued || step.op === "rescue",
    },
  };
};

const commandFor = (step: WorkspaceCommand, existing: boolean) =>
  Match.value(step).pipe(
    Match.discriminatorsExhaustive("op")({
      allocate: ({ same, workspace }) =>
        new AllocateWorkspace({
          branch: Branch.make(
            same || !existing ? `worker/slug-${workspace}` : "worker/other"
          ),
          host: Host.make("worker-host-a"),
          owner: owners[0],
          path: WorkspacePath.make(
            `/home/agent/Code/.worktrees/slug-${workspace}`
          ),
          repo,
          workerType: "pi-durable",
        }),
      harvest: ({ dirty, unpushed }) =>
        new MarkHarvested({
          actor: owners[1],
          dirty,
          headSha,
          unpushedCommits: unpushed,
        }),
      orphan: () =>
        new FlagOrphaned({ actor: owners[2], reason: "no live owner" }),
      rescue: () =>
        new MarkTranscriptRescued({
          actor: owners[1],
          location: "archive/transcripts",
          transcripts: 2,
        }),
      retire: ({ dirty, force, unpushed }) =>
        new RetireWorkspace({
          actor: owners[1],
          force: force ? proof : null,
          observed: { dirty, unpushedCommits: unpushed },
        }),
    })
  );

it.effect.prop(
  "workspace receipts refuse unsafe retirement unless forced with proof, and the orphan read lists exactly the stale unretired ones",
  [Arbitrary.schema(History), Arbitrary.schema(OlderThan)],
  ([history, olderThanMinutes]) => {
    const time = { now: 0 };

    const { control, layer } = make({ manual: true, now: () => time.now });

    const world = Work.layer(workHandlers).pipe(
      Layer.provideMerge(Layer.mergeAll(layer, WorkMemory))
    );

    return Effect.gen(function* replayWorkspaces() {
      const receipts = yield* WorkspaceReceipt;
      const store = yield* WorkStore;
      const model = new Map<number, ModelWorkspace>();

      for (const step of history) {
        if (step.op === "advance") {
          time.now += step.minutes * minute;

          continue;
        }

        const current = model.get(step.workspace);
        const outcome = outcomeOf(step, current);

        const result = yield* receipts
          .send(idOf(step.workspace), commandFor(step, current !== undefined))
          .pipe(Effect.result);

        if (outcome.kind === "refused") {
          assert(Result.isFailure(result), `${step.op} should be refused`);

          expect(result.failure._tag).toBe(outcome.tag);

          if (outcome.reasons !== undefined) {
            expect(result.failure).toMatchObject({ reasons: outcome.reasons });
          }

          continue;
        }

        assert(Result.isSuccess(result), `${step.op} should be accepted`);

        if (outcome.kind === "unchanged") {
          expect(result.success.events).toStrictEqual([]);

          continue;
        }

        if (outcome.overridden !== undefined) {
          expect(result.success.events).toMatchObject([
            {
              forced: outcome.overridden.length === 0 ? null : proof,
              overridden: outcome.overridden,
            },
          ]);
        }

        model.set(step.workspace, { ...outcome.next, touchedAt: time.now });
      }

      yield* control.drain;
      const olderThan = olderThanMinutes * minute;
      const listed: OrphanedWorkspace[] = [];
      let after: string | undefined;

      for (let page = 0; page < 4; page += 1) {
        const result = yield* store.orphanedWorkspaces(
          { olderThan, repo },
          { after, take: 1 }
        );

        listed.push(...result.entries);

        if (result.cursor === null) {
          break;
        }

        after = result.cursor;
      }

      const expected = [...model.entries()]
        .flatMap(([index, workspace]) =>
          !workspace.retired &&
          (workspace.orphaned || workspace.touchedAt <= olderThan)
            ? [{ id: idOf(index), touchedAt: workspace.touchedAt }]
            : []
        )
        .toSorted(
          (left, right) =>
            left.touchedAt - right.touchedAt || left.id.localeCompare(right.id)
        );

      expect(
        listed.map(({ id, workspace }) => ({
          id,
          touchedAt: workspace.touchedAt,
        }))
      ).toStrictEqual(expected);
    }).pipe(Effect.provide(world));
  },
  { arbitrary: { runs: 200 }, timeout: 60_000 }
);
