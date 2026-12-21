import { expect, it } from "@effect/vitest";
import {
  Branch,
  Disposition,
  GitSha,
  Host,
  Owner,
  PrDispositionRecorded,
  prIdFor,
  RepoId,
  WorkspaceAllocated,
  workspaceIdForSlug,
  WorkspacePath,
} from "@rat-king/work-domain";
import { Effect, Exit } from "effect";

import { sqliteWorkFixture } from "./sqlite-work.ts";

const repo = RepoId.make("acme/widget");

const owner = Owner.make("acme/worker-1");

const sha = GitSha.make("a".repeat(40));

it.effect(
  "persists workspace and PR events idempotently, aborts divergent replays, and survives Rung 1 SQLite wipe-and-replay",
  () =>
    Effect.gen(function* runWorkSqlSuite() {
      const { store, wipe } = yield* sqliteWorkFixture;

      const workspaceId = workspaceIdForSlug(repo, "feat-lock");
      const prId = prIdFor(repo, 42);

      const workspaceRow = {
        event: new WorkspaceAllocated({
          at: 1000,
          branch: Branch.make("worker/feat-lock"),
          host: Host.make("worker-host-a"),
          owner,
          path: WorkspacePath.make("/work/acme/widget/feat-lock"),
          repo,
          workerType: "t3-worktree",
        }),
        seq: 1,
        stream: `WorkspaceReceipt/${workspaceId}`,
        workspace: workspaceId,
      };

      const prRow = {
        event: new PrDispositionRecorded({
          actor: owner,
          at: 2000,
          disposition: Disposition.cases["open-needs-triage"].make({}),
          headSha: sha,
          number: 42,
          previous: null,
          proof: "opened from worker checkout",
          repo,
        }),
        pr: prId,
        seq: 1,
        stream: `PrDisposition/${prId}`,
      };

      yield* store.recordWorkspace([workspaceRow]);
      yield* store.recordWorkspace([workspaceRow]);
      yield* store.recordPr([prRow]);
      yield* store.recordPr([prRow]);

      const divergentExit = yield* Effect.exit(
        store.recordWorkspace([
          {
            ...workspaceRow,
            event: new WorkspaceAllocated({
              at: 9999,
              branch: Branch.make("worker/divergent"),
              host: Host.make("worker-host-b"),
              owner,
              path: WorkspacePath.make("/work/acme/widget/divergent"),
              repo,
              workerType: "t3-worktree",
            }),
          },
        ])
      );

      expect(Exit.isFailure(divergentExit)).toBe(true);

      const orphansBefore = yield* store.orphanedWorkspaces(
        { olderThan: 5000, repo },
        { after: undefined, take: 20 }
      );

      const prsBefore = yield* store.untriagedPrs(
        { repo },
        { after: undefined, take: 20 }
      );

      expect(orphansBefore.entries).toHaveLength(1);
      expect(prsBefore.entries).toHaveLength(1);

      yield* wipe;

      expect(
        (yield* store.orphanedWorkspaces(
          { olderThan: 5000, repo },
          { after: undefined, take: 20 }
        )).entries
      ).toHaveLength(0);

      expect(
        (yield* store.untriagedPrs({ repo }, { after: undefined, take: 20 }))
          .entries
      ).toHaveLength(0);

      yield* store.recordWorkspace([workspaceRow]);
      yield* store.recordPr([prRow]);

      expect(
        (yield* store.orphanedWorkspaces(
          { olderThan: 5000, repo },
          { after: undefined, take: 20 }
        )).entries
      ).toEqual(orphansBefore.entries);

      expect(
        (yield* store.untriagedPrs({ repo }, { after: undefined, take: 20 }))
          .entries
      ).toEqual(prsBefore.entries);
    }).pipe(Effect.scoped)
);
