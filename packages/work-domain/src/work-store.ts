/* oxlint-disable eslint/max-classes-per-file, eslint/no-redeclare -- The work store port, its rows and its query values share one read contract. */
import type { Query } from "@alchemy.run/domain";
import { Context, Schema } from "effect";
import type { Effect } from "effect";

import { PrDispositionRecorded, PrId, PrNumber } from "./pr-disposition.ts";
import type { InvalidWorkCursor, WorkUnavailable } from "./records.ts";
import { GitSha, Millis, Owner, RepoId } from "./records.ts";
import {
  TranscriptRescued,
  WorkspaceAllocated,
  WorkspaceHarvested,
  WorkspaceId,
  WorkspaceOrphaned,
  WorkspaceRecord,
  WorkspaceRetired,
} from "./workspace.ts";

const Position = { seq: Schema.Int, stream: Schema.String };

export const WorkspaceEventRow = Schema.Struct({
  ...Position,
  event: Schema.Union([
    WorkspaceAllocated,
    WorkspaceHarvested,
    TranscriptRescued,
    WorkspaceRetired,
    WorkspaceOrphaned,
  ]),
  workspace: WorkspaceId,
});

export type WorkspaceEventRow = typeof WorkspaceEventRow.Type;

export const PrEventRow = Schema.Struct({
  ...Position,
  event: PrDispositionRecorded,
  pr: PrId,
});

export type PrEventRow = typeof PrEventRow.Type;

export const OrphanedWorkspacesInput = Schema.Struct({
  olderThan: Millis,
  repo: Schema.NullOr(RepoId),
});

export type OrphanedWorkspacesInput = typeof OrphanedWorkspacesInput.Type;

export const OrphanedWorkspace = Schema.Struct({
  id: WorkspaceId,
  workspace: WorkspaceRecord,
});

export type OrphanedWorkspace = typeof OrphanedWorkspace.Type;

export const UntriagedPrsInput = Schema.Struct({ repo: RepoId });

export type UntriagedPrsInput = typeof UntriagedPrsInput.Type;

export const UntriagedPr = Schema.Struct({
  actor: Owner,
  at: Millis,
  headSha: GitSha,
  id: PrId,
  number: PrNumber,
  repo: RepoId,
});

export type UntriagedPr = typeof UntriagedPr.Type;

type ReadFailure = WorkUnavailable | InvalidWorkCursor;

export class WorkStore extends Context.Service<
  WorkStore,
  {
    readonly recordWorkspace: (
      rows: readonly WorkspaceEventRow[]
    ) => Effect.Effect<void, WorkUnavailable>;
    readonly recordPr: (
      rows: readonly PrEventRow[]
    ) => Effect.Effect<void, WorkUnavailable>;
    readonly orphanedWorkspaces: (
      input: OrphanedWorkspacesInput,
      page: Query.PageRequest
    ) => Effect.Effect<Query.Page<OrphanedWorkspace>, ReadFailure>;
    readonly untriagedPrs: (
      input: UntriagedPrsInput,
      page: Query.PageRequest
    ) => Effect.Effect<Query.Page<UntriagedPr>, ReadFailure>;
  }
>()("rat-king/work/WorkStore") {}
