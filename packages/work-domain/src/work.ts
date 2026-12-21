/* oxlint-disable eslint/max-classes-per-file, oxc/no-barrel-file -- Work is the named workspace contract for its aggregates, reads and policies. */
import { Model, Policy } from "@alchemy.run/domain";
import { DateTime, Effect, Layer, Predicate } from "effect";

import { PrDisposition } from "./pr-disposition.ts";
import {
  ExpireStaleScopes,
  ScopeAcquired,
  ScopeLock,
  ScopeRenewed,
} from "./scope-lock.ts";
import {
  ActiveScopes,
  OrphanedWorkspaces,
  orphanedWorkspacesLive,
  PrIndex,
  prIndexLive,
  UntriagedPrs,
  untriagedPrsLive,
  WorkspaceIndex,
  workspaceIndexLive,
} from "./views.ts";
import { WorkspaceReceipt } from "./workspace.ts";

export class ArmScopeExpiry extends Policy("ArmScopeExpiry", {
  from: ScopeLock,
  on: [ScopeAcquired, ScopeRenewed],
}) {}

const armScopeExpiry = ArmScopeExpiry.toLayer(
  Effect.gen(function* buildScopeExpiry() {
    const locks = yield* ScopeLock;

    return Effect.fn("Work.armScopeExpiry")(function* scheduleExpiry({
      event,
      source,
    }) {
      const { epoch, until } = Predicate.isTagged(event, "ScopeAcquired")
        ? event.lease
        : event;

      yield* locks.schedule(source, new ExpireStaleScopes({}), {
        at: DateTime.makeUnsafe(until),
        commandId: `scope-expiry:${epoch}`,
      });
    });
  })
);

export class Work extends Model("Work", {
  aggregates: [ScopeLock, WorkspaceReceipt, PrDisposition],
  policies: [ArmScopeExpiry],
  projections: [WorkspaceIndex, PrIndex],
  queries: [OrphanedWorkspaces, UntriagedPrs],
  views: [ActiveScopes],
}) {}

export const workPolicies = armScopeExpiry;

export const workReads = Layer.mergeAll(
  workspaceIndexLive,
  prIndexLive,
  orphanedWorkspacesLive,
  untriagedPrsLive
);

export const workHandlers = Layer.merge(workPolicies, workReads);

export * from "./pr-disposition.ts";

export * from "./records.ts";

export * from "./scope-lock.ts";

export * from "./scope-path.ts";

export * from "./views.ts";

export * from "./work-memory.ts";

export * from "./work-store.ts";

export * from "./workspace.ts";
