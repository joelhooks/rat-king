import * as InMemory from "@alchemy.run/domain/InMemory";
import { expect, it } from "@effect/vitest";
import {
  Branch,
  ClaimId,
  Disposition,
  GitSha,
  Host,
  Owner,
  RepoId,
  ScopePath,
  Work,
  workHandlers,
  WorkMemory,
  WorkspaceId,
  WorkspacePath,
} from "@rat-king/work-domain";
import { Effect, Layer } from "effect";

import { WorkApi } from "../src/work-api.ts";
import { makeWorkHandlers } from "../src/work-mcp.ts";

const repo = RepoId.make("acme/widget");

const workerA = Owner.make("acme/t3-worker-a");

const workerB = Owner.make("acme/t3-worker-b");

const sha = GitSha.make("b".repeat(40));

it.live(
  "enforces exclusive write scopes, safe workspace retirement, and PR dispositions through the MCP handlers",
  () =>
    Effect.gen(function* runWorkMcp() {
      const platform = InMemory.make();

      const world = Work.layer(workHandlers).pipe(
        Layer.provide(Layer.mergeAll(platform.layer, WorkMemory))
      );

      yield* Effect.gen(function* exerciseHandlers() {
        const client = yield* WorkApi.clientInProcess;
        const mcpA = makeWorkHandlers({ client, owner: workerA });
        const mcpB = makeWorkHandlers({ client, owner: workerB });

        const acquired = yield* mcpA.work_acquire_scope({
          branch: Branch.make("worker/a"),
          claimId: ClaimId.make("claim-a"),
          paths: [ScopePath.make("packages/core/**")],
          repo,
          ttlMillis: 300_000,
          workerType: "t3-worktree",
        });

        expect(acquired).toMatchObject({
          lease: { epoch: 1, owner: workerA },
          ok: true,
        });

        const conflict = yield* mcpB.work_acquire_scope({
          branch: Branch.make("worker/b"),
          claimId: ClaimId.make("claim-b"),
          paths: [ScopePath.make("packages/core/src/index.ts")],
          repo,
          ttlMillis: 300_000,
          workerType: "t3-worktree",
        });

        expect(conflict).toMatchObject({ failed: "ScopeConflict" });

        const active = yield* mcpB.work_active_scopes({ repo });

        expect(active).toMatchObject({ ok: true, repo });

        const allocated = yield* mcpA.work_allocate_workspace({
          branch: Branch.make("worker/a"),
          host: Host.make("worker-host-a"),
          path: WorkspacePath.make("/work/acme/widget/a"),
          repo,
          slug: "a",
          workerType: "t3-worktree",
        });

        const workspaceId = WorkspaceId.make("acme/widget:a");

        expect(allocated).toMatchObject({ ok: true, workspaceId });

        const unsafeRetire = yield* mcpA.work_retire_workspace({
          dirty: true,
          unpushedCommits: 1,
          workspaceId,
        });

        expect(unsafeRetire).toMatchObject({ failed: "WorkspaceUnsafe" });

        yield* mcpA.work_harvest_workspace({
          dirty: false,
          headSha: sha,
          unpushedCommits: 0,
          workspaceId,
        });

        yield* mcpA.work_rescue_transcript({
          location: "transcript-archive/a",
          transcripts: 2,
          workspaceId,
        });

        const retired = yield* mcpA.work_retire_workspace({
          dirty: false,
          unpushedCommits: 0,
          workspaceId,
        });

        expect(retired).toMatchObject({ ok: true, workspaceId });

        const recorded = yield* mcpA.work_record_pr({
          disposition: Disposition.cases["open-needs-triage"].make({}),
          headSha: sha,
          number: 77,
          proof: "PR opened by worker A",
          repo,
        });

        expect(recorded).toMatchObject({ ok: true, prId: "acme/widget#77" });

        const released = yield* mcpA.work_release_scope({
          claimId: ClaimId.make("claim-a"),
          epoch: 1,
          repo,
        });

        expect(released).toMatchObject({ ok: true, repo });

        const acquiredAfterRelease = yield* mcpB.work_acquire_scope({
          branch: Branch.make("worker/b"),
          claimId: ClaimId.make("claim-b"),
          paths: [ScopePath.make("packages/core/src/index.ts")],
          repo,
          ttlMillis: 300_000,
          workerType: "t3-worktree",
        });

        expect(acquiredAfterRelease).toMatchObject({
          lease: { epoch: 2, owner: workerB },
          ok: true,
        });
      }).pipe(Effect.provide(world));
    }).pipe(Effect.scoped)
);
