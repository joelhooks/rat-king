/* oxlint-disable eslint/max-classes-per-file -- Work projections and queries share one read contract. */
import { Projection, Query, View } from "@alchemy.run/domain";
import { Effect, Schema } from "effect";

import { PrDisposition, PrDispositionRecorded } from "./pr-disposition.ts";
import { InvalidWorkCursor, WorkUnavailable } from "./records.ts";
import { foldLeases, ScopeLease, ScopeLock } from "./scope-lock.ts";
import {
  OrphanedWorkspace,
  OrphanedWorkspacesInput,
  UntriagedPr,
  UntriagedPrsInput,
  WorkStore,
} from "./work-store.ts";
import {
  TranscriptRescued,
  WorkspaceAllocated,
  WorkspaceHarvested,
  WorkspaceOrphaned,
  WorkspaceReceipt,
  WorkspaceRetired,
} from "./workspace.ts";

export class ActiveScopes extends View("ActiveScopes", {
  evolve: {
    ScopeAcquired: foldLeases,
    ScopeExpired: foldLeases,
    ScopeReleased: foldLeases,
    ScopeRenewed: foldLeases,
  },
  from: [ScopeLock],
  initial: [],
  key: ScopeLock,
  state: Schema.Array(ScopeLease),
}) {}

export class WorkspaceIndex extends Projection("WorkspaceIndex", {
  from: [WorkspaceReceipt],
  key: WorkspaceReceipt,
  on: [
    WorkspaceAllocated,
    WorkspaceHarvested,
    TranscriptRescued,
    WorkspaceRetired,
    WorkspaceOrphaned,
  ],
}) {}

export const workspaceIndexLive = WorkspaceIndex.toLayer(
  Effect.gen(function* buildWorkspaceIndex() {
    const store = yield* WorkStore;

    return (batch) =>
      store
        .recordWorkspace(
          batch.map(({ envelope, event, key }) => ({
            event,
            seq: envelope.seq,
            stream: envelope.stream,
            workspace: key.id,
          }))
        )
        .pipe(Effect.orDie);
  }),
  { batch: { size: 25 } }
);

export class PrIndex extends Projection("PrIndex", {
  from: [PrDisposition],
  key: PrDisposition,
  on: [PrDispositionRecorded],
}) {}

export const prIndexLive = PrIndex.toLayer(
  Effect.gen(function* buildPrIndex() {
    const store = yield* WorkStore;

    return (batch) =>
      store
        .recordPr(
          batch.map(({ envelope, event, key }) => ({
            event,
            pr: key.id,
            seq: envelope.seq,
            stream: envelope.stream,
          }))
        )
        .pipe(Effect.orDie);
  }),
  { batch: { size: 25 } }
);

const take = { default: 50, max: 200 };

export class OrphanedWorkspaces extends Query("OrphanedWorkspaces", {
  input: OrphanedWorkspacesInput.fields,
  paged: true,
  rejects: [WorkUnavailable, InvalidWorkCursor],
  success: OrphanedWorkspace,
  waitsFor: [WorkspaceIndex],
}) {}

export const orphanedWorkspacesLive = OrphanedWorkspaces.toLayer(
  Effect.gen(function* buildOrphanedWorkspaces() {
    const store = yield* WorkStore;

    return (input, page) => store.orphanedWorkspaces(input, page);
  }),
  { take }
);

export class UntriagedPrs extends Query("UntriagedPrs", {
  input: UntriagedPrsInput.fields,
  paged: true,
  rejects: [WorkUnavailable, InvalidWorkCursor],
  success: UntriagedPr,
  waitsFor: [PrIndex],
}) {}

export const untriagedPrsLive = UntriagedPrs.toLayer(
  Effect.gen(function* buildUntriagedPrs() {
    const store = yield* WorkStore;

    return (input, page) => store.untriagedPrs(input, page);
  }),
  { take }
);
