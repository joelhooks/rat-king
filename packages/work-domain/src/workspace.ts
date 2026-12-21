/* oxlint-disable eslint/max-classes-per-file, eslint/no-redeclare -- WorkspaceReceipt schemas, commands, events and rejections form one contract. */
import { Aggregate, Command, Event, Rejection } from "@alchemy.run/domain";
import { DateTime, Effect, Match, Predicate, Schema } from "effect";
import { Digest, sha256 } from "effect/crypto/Digest";

import {
  Branch,
  Count,
  GitSha,
  Millis,
  Owner,
  RepoId,
  Text,
  WorkerType,
} from "./records.ts";

export const WorkspaceId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/u)
).pipe(Schema.brand("WorkspaceId"));

export type WorkspaceId = typeof WorkspaceId.Type;

export const Host = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/u)
).pipe(Schema.brand("WorkspaceHost"));

export type Host = typeof Host.Type;

export const WorkspacePath = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^\/[^\0]*$/u)
).pipe(Schema.brand("WorkspacePath"));

export type WorkspacePath = typeof WorkspacePath.Type;

export const workspaceIdForSlug = (repo: RepoId, slug: string) =>
  WorkspaceId.make(`${repo}:${slug}`);

const trimmedPath = (path: WorkspacePath) =>
  path.length > 1 ? path.replace(/\/+$/u, "") : path;

export const workspaceIdForPath = Effect.fn("Work.workspaceIdForPath")(
  function* hashWorkspacePath(host: Host, path: WorkspacePath) {
    const digest = yield* Digest;

    const hex = yield* digest.digestHex(
      sha256,
      new TextEncoder().encode(`${host}\n${trimmedPath(path)}`)
    );

    return WorkspaceId.make(`path:${hex}`);
  }
);

export const WorkspaceFields = {
  branch: Branch,
  host: Host,
  owner: Owner,
  path: WorkspacePath,
  repo: RepoId,
  workerType: WorkerType,
};

const Observed = Schema.Struct({
  dirty: Schema.Boolean,
  unpushedCommits: Count,
});

export type Observed = typeof Observed.Type;

const Force = Schema.Struct({ proof: Text, reason: Text });

export const UnsafeReason = Schema.Literals([
  "dirty",
  "unpushed",
  "unharvested",
  "unrescued",
]);

export type UnsafeReason = typeof UnsafeReason.Type;

const Actor = { actor: Owner };

const At = { at: Millis };

export class WorkspaceAllocated extends Event("WorkspaceAllocated", {
  ...WorkspaceFields,
  ...At,
}) {}

export class WorkspaceHarvested extends Event("WorkspaceHarvested", {
  ...Actor,
  ...At,
  dirty: Schema.Boolean,
  headSha: GitSha,
  unpushedCommits: Count,
}) {}

export class TranscriptRescued extends Event("TranscriptRescued", {
  ...Actor,
  ...At,
  location: Text,
  transcripts: Count,
}) {}

export class WorkspaceRetired extends Event("WorkspaceRetired", {
  ...Actor,
  ...At,
  forced: Schema.NullOr(Force),
  observed: Observed,
  overridden: Schema.Array(UnsafeReason),
}) {}

export class WorkspaceOrphaned extends Event("WorkspaceOrphaned", {
  ...Actor,
  ...At,
  reason: Text,
}) {}

export class WorkspaceExists extends Rejection("WorkspaceExists", {}) {}

export class UnknownWorkspace extends Rejection("UnknownWorkspace", {}) {}

export class WorkspaceClosed extends Rejection("WorkspaceClosed", {}) {}

export class WorkspaceNotHarvested extends Rejection(
  "WorkspaceNotHarvested",
  {}
) {}

export class WorkspaceUnsafe extends Rejection("WorkspaceUnsafe", {
  reasons: Schema.NonEmptyArray(UnsafeReason),
}) {}

export class AllocateWorkspace extends Command("AllocateWorkspace", {
  events: [WorkspaceAllocated],
  input: WorkspaceFields,
  rejects: [WorkspaceExists],
  target: WorkspaceId,
}) {}

export class MarkHarvested extends Command("MarkHarvested", {
  events: [WorkspaceHarvested],
  input: {
    ...Actor,
    dirty: Schema.Boolean,
    headSha: GitSha,
    unpushedCommits: Count,
  },
  rejects: [UnknownWorkspace, WorkspaceClosed],
  target: WorkspaceId,
}) {}

export class MarkTranscriptRescued extends Command("MarkTranscriptRescued", {
  events: [TranscriptRescued],
  input: { ...Actor, location: Text, transcripts: Count },
  rejects: [UnknownWorkspace, WorkspaceClosed, WorkspaceNotHarvested],
  target: WorkspaceId,
}) {}

export class RetireWorkspace extends Command("RetireWorkspace", {
  events: [WorkspaceRetired],
  input: { ...Actor, force: Schema.NullOr(Force), observed: Observed },
  rejects: [UnknownWorkspace, WorkspaceUnsafe],
  target: WorkspaceId,
}) {}

export class FlagOrphaned extends Command("FlagOrphaned", {
  events: [WorkspaceOrphaned],
  input: { ...Actor, reason: Text },
  rejects: [UnknownWorkspace, WorkspaceClosed],
  target: WorkspaceId,
}) {}

const Harvest = Schema.Struct({
  ...At,
  dirty: Schema.Boolean,
  headSha: GitSha,
  unpushedCommits: Count,
});

const Rescue = Schema.Struct({ ...At, location: Text, transcripts: Count });

const Retirement = Schema.Struct({
  ...Actor,
  ...At,
  forced: Schema.NullOr(Force),
  overridden: Schema.Array(UnsafeReason),
});

const Orphaning = Schema.Struct({ ...Actor, ...At, reason: Text });

export const WorkspaceRecord = Schema.Struct({
  ...WorkspaceFields,
  allocatedAt: Millis,
  harvest: Schema.NullOr(Harvest),
  orphaned: Schema.NullOr(Orphaning),
  rescue: Schema.NullOr(Rescue),
  retired: Schema.NullOr(Retirement),
  touchedAt: Millis,
});

export type WorkspaceRecord = typeof WorkspaceRecord.Type;

export const WorkspaceSnapshot = Schema.NullOr(WorkspaceRecord);

export type WorkspaceEvent =
  | WorkspaceAllocated
  | WorkspaceHarvested
  | TranscriptRescued
  | WorkspaceRetired
  | WorkspaceOrphaned;

export const foldWorkspace = (
  workspace: WorkspaceRecord | null,
  event: WorkspaceEvent
): WorkspaceRecord | null => {
  if (Predicate.isTagged(event, "WorkspaceAllocated")) {
    const { at, branch, host, owner, path, repo, workerType } = event;

    return {
      allocatedAt: at,
      branch,
      harvest: null,
      host,
      orphaned: null,
      owner,
      path,
      repo,
      rescue: null,
      retired: null,
      touchedAt: at,
      workerType,
    };
  }

  if (workspace === null) {
    return workspace;
  }

  const touched = { ...workspace, touchedAt: event.at };

  return Match.value(event).pipe(
    Match.tagsExhaustive({
      TranscriptRescued: ({ at, location, transcripts }) => ({
        ...touched,
        rescue: { at, location, transcripts },
      }),
      WorkspaceHarvested: ({ at, dirty, headSha, unpushedCommits }) => ({
        ...touched,
        harvest: { at, dirty, headSha, unpushedCommits },
      }),
      WorkspaceOrphaned: ({ actor, at, reason }) => ({
        ...touched,
        orphaned: { actor, at, reason },
      }),
      WorkspaceRetired: ({ actor, at, forced, overridden }) => ({
        ...touched,
        retired: { actor, at, forced, overridden },
      }),
    })
  );
};

export const unsafeReasons = (
  workspace: WorkspaceRecord,
  observed: Observed
): readonly UnsafeReason[] => [
  ...(observed.dirty ? (["dirty"] as const) : []),
  ...(observed.unpushedCommits > 0 ? (["unpushed"] as const) : []),
  ...(workspace.harvest === null ? (["unharvested"] as const) : []),
  ...(workspace.rescue === null ? (["unrescued"] as const) : []),
];

const sameAllocation = (
  workspace: WorkspaceRecord,
  fields: AllocateWorkspace
) =>
  workspace.branch === fields.branch &&
  workspace.host === fields.host &&
  workspace.owner === fields.owner &&
  workspace.path === fields.path &&
  workspace.repo === fields.repo &&
  workspace.workerType === fields.workerType;

const whenOpen = <R>(
  workspace: WorkspaceRecord | null,
  record: (open: WorkspaceRecord) => R
) => {
  if (workspace === null) {
    return new UnknownWorkspace({});
  }

  if (workspace.retired !== null) {
    return new WorkspaceClosed({});
  }

  return record(workspace);
};

const evolveWorkspace = (
  workspace: WorkspaceRecord | null,
  event: WorkspaceEvent
) => foldWorkspace(workspace, event);

export class WorkspaceReceipt extends Aggregate("WorkspaceReceipt", {
  commands: [
    AllocateWorkspace,
    MarkHarvested,
    MarkTranscriptRescued,
    RetireWorkspace,
    FlagOrphaned,
  ],
  decide: {
    AllocateWorkspace: (workspace, fields, { now }) => {
      if (workspace !== null) {
        return sameAllocation(workspace, fields) ? [] : new WorkspaceExists({});
      }

      const { branch, host, owner, path, repo, workerType } = fields;

      return [
        new WorkspaceAllocated({
          at: DateTime.toEpochMillis(now),
          branch,
          host,
          owner,
          path,
          repo,
          workerType,
        }),
      ];
    },
    FlagOrphaned: (workspace, { actor, reason }, { now }) =>
      whenOpen(workspace, ({ orphaned }) =>
        orphaned === null
          ? [
              new WorkspaceOrphaned({
                actor,
                at: DateTime.toEpochMillis(now),
                reason,
              }),
            ]
          : []
      ),
    MarkHarvested: (workspace, report, { now }) =>
      whenOpen(workspace, () => [
        new WorkspaceHarvested({
          actor: report.actor,
          at: DateTime.toEpochMillis(now),
          dirty: report.dirty,
          headSha: report.headSha,
          unpushedCommits: report.unpushedCommits,
        }),
      ]),
    MarkTranscriptRescued: (workspace, report, { now }) =>
      whenOpen(workspace, ({ harvest }) =>
        harvest === null
          ? new WorkspaceNotHarvested({})
          : [
              new TranscriptRescued({
                actor: report.actor,
                at: DateTime.toEpochMillis(now),
                location: report.location,
                transcripts: report.transcripts,
              }),
            ]
      ),
    RetireWorkspace: (workspace, { actor, force, observed }, { now }) => {
      if (workspace === null) {
        return new UnknownWorkspace({});
      }

      if (workspace.retired !== null) {
        return [];
      }

      const [first, ...rest] = unsafeReasons(workspace, observed);

      if (first !== undefined && force === null) {
        return new WorkspaceUnsafe({ reasons: [first, ...rest] });
      }

      return [
        new WorkspaceRetired({
          actor,
          at: DateTime.toEpochMillis(now),
          forced: first === undefined ? null : force,
          observed,
          overridden: first === undefined ? [] : [first, ...rest],
        }),
      ];
    },
  },
  evolve: {
    TranscriptRescued: evolveWorkspace,
    WorkspaceAllocated: evolveWorkspace,
    WorkspaceHarvested: evolveWorkspace,
    WorkspaceOrphaned: evolveWorkspace,
    WorkspaceRetired: evolveWorkspace,
  },
  id: WorkspaceId,
  initial: null,
  state: WorkspaceSnapshot,
}) {}
