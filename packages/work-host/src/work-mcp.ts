/* oxlint-disable rat-stack-boundaries/no-hand-rolled-surface -- MCP projects the WorkApi Domain client directly; this repository has no @rat-stack/capability package. */
import {
  Branch,
  ClaimId,
  Count,
  Disposition,
  Epoch,
  GitSha,
  Host,
  liveLeases,
  Millis,
  PrAlreadyMerged,
  prIdFor,
  PrNumber,
  RepoId,
  ScopeConflict,
  ScopeLost,
  ScopePaths,
  ScopeTtlMillis,
  Text,
  WorkerType,
  WorkspaceId,
  workspaceIdForSlug,
  WorkspacePath,
  WorkspaceUnsafe,
} from "@rat-king/work-domain";
import type { Owner } from "@rat-king/work-domain";
import {
  Cause,
  Clock,
  Effect,
  Layer,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import { McpServer, Tool, Toolkit } from "effect/ai";

import type { WorkApi } from "./work-api.ts";

export type WorkApiClient = Effect.Success<typeof WorkApi.clientInProcess>;

export interface WorkMcpOptions {
  readonly client: WorkApiClient;
  readonly owner: Owner;
  readonly token?: Redacted.Redacted | undefined;
}

const PageSize = Schema.Int.check(
  Schema.isBetween({ maximum: 100, minimum: 1 })
);

const ForceInput = Schema.Struct({
  proof: Text,
  reason: Text,
});

export const workTools = Toolkit.make(
  Tool.make("work_acquire_scope", {
    description:
      "Acquire an exclusive write-scope lease for one repository and path/glob set. Fails with ScopeConflict listing every conflicting holder if any path overlaps a live lease.",
    parameters: Schema.Struct({
      branch: Branch,
      claimId: ClaimId,
      paths: ScopePaths,
      repo: RepoId,
      ttlMillis: ScopeTtlMillis,
      workerType: WorkerType,
    }),
    success: Schema.Json,
  }).annotate(Tool.Destructive, false),
  Tool.make("work_renew_scope", {
    description: "Extend a held write-scope lease using its epoch and claimId.",
    parameters: Schema.Struct({
      claimId: ClaimId,
      epoch: Epoch,
      repo: RepoId,
      ttlMillis: ScopeTtlMillis,
    }),
    success: Schema.Json,
  }).annotate(Tool.Destructive, false),
  Tool.make("work_release_scope", {
    description:
      "Release a held write-scope lease cleanly after finishing work.",
    parameters: Schema.Struct({
      claimId: ClaimId,
      epoch: Epoch,
      repo: RepoId,
    }),
    success: Schema.Json,
  }).annotate(Tool.Destructive, false),
  Tool.make("work_active_scopes", {
    description: "List currently live write-scope leases held on a repository.",
    parameters: Schema.Struct({
      repo: RepoId,
    }),
    success: Schema.Json,
  })
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Readonly, true),
  Tool.make("work_allocate_workspace", {
    description:
      "Record a worker checkout allocation in the durable WorkspaceReceipt ledger.",
    parameters: Schema.Struct({
      branch: Branch,
      host: Host,
      path: WorkspacePath,
      repo: RepoId,
      slug: Schema.NonEmptyString,
      workerType: WorkerType,
    }),
    success: Schema.Json,
  }).annotate(Tool.Destructive, false),
  Tool.make("work_harvest_workspace", {
    description:
      "Record a workspace harvest receipt with head SHA and git cleanliness.",
    parameters: Schema.Struct({
      dirty: Schema.Boolean,
      headSha: GitSha,
      unpushedCommits: Count,
      workspaceId: WorkspaceId,
    }),
    success: Schema.Json,
  }).annotate(Tool.Destructive, false),
  Tool.make("work_rescue_transcript", {
    description:
      "Record a verified transcript rescue receipt before workspace retirement.",
    parameters: Schema.Struct({
      location: Text,
      transcripts: Count,
      workspaceId: WorkspaceId,
    }),
    success: Schema.Json,
  }).annotate(Tool.Destructive, false),
  Tool.make("work_retire_workspace", {
    description:
      "Retire a worker workspace. Refuses with WorkspaceUnsafe if dirty, unpushed, unharvested, or unrescued unless force is supplied with reason and proof.",
    parameters: Schema.Struct({
      dirty: Schema.Boolean,
      force: Schema.optionalKey(ForceInput),
      unpushedCommits: Count,
      workspaceId: WorkspaceId,
    }),
    success: Schema.Json,
  }).annotate(Tool.Destructive, false),
  Tool.make("work_flag_orphaned", {
    description:
      "Flag an unretired workspace whose owning session or worker is gone.",
    parameters: Schema.Struct({
      reason: Text,
      workspaceId: WorkspaceId,
    }),
    success: Schema.Json,
  }).annotate(Tool.Destructive, false),
  Tool.make("work_orphaned_workspaces", {
    description:
      "Page unretired workspaces that were flagged orphaned or untouched past olderThan.",
    parameters: Schema.Struct({
      after: Schema.optionalKey(Schema.NonEmptyString),
      olderThan: Millis,
      repo: Schema.optionalKey(RepoId),
      take: Schema.optionalKey(PageSize),
    }),
    success: Schema.Json,
  })
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Readonly, true),
  Tool.make("work_record_pr", {
    description:
      "Record the disposition of a pull request (open-needs-triage, closed-superseded, transferred-to-desk, retained-design-artifact, or merged).",
    parameters: Schema.Struct({
      disposition: Disposition,
      headSha: GitSha,
      number: PrNumber,
      proof: Text,
      repo: RepoId,
    }),
    success: Schema.Json,
  }).annotate(Tool.Destructive, false),
  Tool.make("work_untriaged_prs", {
    description:
      "Page pull requests in a repository whose latest disposition is open-needs-triage.",
    parameters: Schema.Struct({
      after: Schema.optionalKey(Schema.NonEmptyString),
      repo: RepoId,
      take: Schema.optionalKey(PageSize),
    }),
    success: Schema.Json,
  })
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Readonly, true)
);

const authHeaders = (token: Redacted.Redacted | undefined) =>
  token === undefined
    ? undefined
    : { authorization: `Bearer ${Redacted.value(token)}` };

const toJson = (value: Schema.Json): Schema.Json => value;

const leaseJson = (lease: {
  readonly branch: string;
  readonly claimId: string;
  readonly epoch: number;
  readonly owner: string;
  readonly paths: readonly string[];
  readonly since: number;
  readonly until: number;
  readonly workerType: string;
}) => ({
  branch: lease.branch,
  claimId: lease.claimId,
  epoch: lease.epoch,
  owner: lease.owner,
  paths: [...lease.paths],
  since: lease.since,
  until: lease.until,
  workerType: lease.workerType,
});

const formatCause = <E>(cause: Cause.Cause<E>): Schema.Json => {
  const error = Cause.squash(cause);

  if (Schema.is(ScopeConflict)(error)) {
    return {
      failed: "ScopeConflict",
      holders: error.holders.map((holder) => ({
        branch: holder.branch,
        epoch: holder.epoch,
        overlaps: holder.overlaps.map((overlap) => ({
          held: overlap.held,
          requested: overlap.requested,
        })),
        owner: holder.owner,
        paths: [...holder.paths],
        until: holder.until,
        workerType: holder.workerType,
      })),
    };
  }

  if (Schema.is(WorkspaceUnsafe)(error)) {
    return {
      failed: "WorkspaceUnsafe",
      reasons: [...error.reasons],
    };
  }

  if (Schema.is(ScopeLost)(error)) {
    return {
      failed: "ScopeLost",
      reason: error.reason,
    };
  }

  if (Schema.is(PrAlreadyMerged)(error)) {
    return {
      failed: "PrAlreadyMerged",
      mergeSha: error.mergeSha,
    };
  }

  if (Predicate.hasProperty(error, "_tag") && Predicate.isString(error._tag)) {
    return { failed: error._tag };
  }

  return { failed: "WorkError", message: Cause.pretty(cause) };
};

const settleJson = <A extends Schema.Json, E>(
  effect: Effect.Effect<A, E>
): Effect.Effect<Schema.Json> =>
  effect.pipe(
    Effect.matchCause({
      onFailure: formatCause,
      onSuccess: toJson,
    })
  );

export const makeWorkHandlers = ({ client, owner, token }: WorkMcpOptions) => {
  const headers = authHeaders(token);
  const callOptions = headers === undefined ? {} : { headers };

  return workTools.of({
    work_acquire_scope: (args) =>
      settleJson(
        client
          .AcquireScope(
            args.repo,
            {
              branch: args.branch,
              claimId: args.claimId,
              owner,
              paths: args.paths,
              ttlMillis: args.ttlMillis,
              workerType: args.workerType,
            },
            callOptions
          )
          .pipe(
            Effect.map((receipt) => ({
              lease:
                receipt.reply.lease === null
                  ? null
                  : leaseJson(receipt.reply.lease),
              ok: true,
              version: receipt.version,
            }))
          )
      ),
    work_active_scopes: (args) =>
      settleJson(
        Effect.gen(function* readActiveScopes() {
          const now = yield* Clock.currentTimeMillis;

          const state = yield* client.ActiveScopes.get(args.repo, callOptions);

          const leases = state === null ? [] : liveLeases(state, now);

          return {
            leases: leases.map(leaseJson),
            ok: true,
            repo: args.repo,
          };
        })
      ),
    work_allocate_workspace: (args) =>
      settleJson(
        Effect.gen(function* allocateWorkspace() {
          const workspaceId = workspaceIdForSlug(args.repo, args.slug);

          const receipt = yield* client.AllocateWorkspace(
            workspaceId,
            {
              branch: args.branch,
              host: args.host,
              owner,
              path: args.path,
              repo: args.repo,
              workerType: args.workerType,
            },
            callOptions
          );

          return { ok: true, version: receipt.version, workspaceId };
        })
      ),
    work_flag_orphaned: (args) =>
      settleJson(
        client
          .FlagOrphaned(
            args.workspaceId,
            { actor: owner, reason: args.reason },
            callOptions
          )
          .pipe(
            Effect.map((receipt) => ({
              ok: true,
              version: receipt.version,
              workspaceId: args.workspaceId,
            }))
          )
      ),
    work_harvest_workspace: (args) =>
      settleJson(
        client
          .MarkHarvested(
            args.workspaceId,
            {
              actor: owner,
              dirty: args.dirty,
              headSha: args.headSha,
              unpushedCommits: args.unpushedCommits,
            },
            callOptions
          )
          .pipe(
            Effect.map((receipt) => ({
              ok: true,
              version: receipt.version,
              workspaceId: args.workspaceId,
            }))
          )
      ),
    work_orphaned_workspaces: (args) =>
      settleJson(
        client
          .OrphanedWorkspaces(
            {
              olderThan: args.olderThan,
              repo: args.repo ?? null,
            },
            args.after === undefined
              ? { ...callOptions, take: args.take ?? 50 }
              : { ...callOptions, after: args.after, take: args.take ?? 50 }
          )
          .pipe(
            Effect.map((page) => ({
              cursor: page.cursor,
              entries: page.entries.map((entry) => ({
                branch: entry.workspace.branch,
                host: entry.workspace.host,
                id: entry.id,
                owner: entry.workspace.owner,
                path: entry.workspace.path,
                repo: entry.workspace.repo,
                touchedAt: entry.workspace.touchedAt,
                workerType: entry.workspace.workerType,
              })),
              ok: true,
            }))
          )
      ),
    work_record_pr: (args) =>
      settleJson(
        Effect.gen(function* recordPr() {
          const prId = prIdFor(args.repo, args.number);

          const receipt = yield* client.RecordPrDisposition(
            prId,
            {
              actor: owner,
              disposition: args.disposition,
              headSha: args.headSha,
              number: args.number,
              proof: args.proof,
              repo: args.repo,
            },
            callOptions
          );

          return { ok: true, prId, version: receipt.version };
        })
      ),
    work_release_scope: (args) =>
      settleJson(
        client
          .ReleaseScope(
            args.repo,
            { claimId: args.claimId, epoch: args.epoch, owner },
            callOptions
          )
          .pipe(
            Effect.map((receipt) => ({
              ok: true,
              repo: args.repo,
              version: receipt.version,
            }))
          )
      ),
    work_renew_scope: (args) =>
      settleJson(
        client
          .RenewScope(
            args.repo,
            {
              claimId: args.claimId,
              epoch: args.epoch,
              owner,
              ttlMillis: args.ttlMillis,
            },
            callOptions
          )
          .pipe(
            Effect.map((receipt) => ({
              ok: true,
              repo: args.repo,
              version: receipt.version,
            }))
          )
      ),
    work_rescue_transcript: (args) =>
      settleJson(
        client
          .MarkTranscriptRescued(
            args.workspaceId,
            {
              actor: owner,
              location: args.location,
              transcripts: args.transcripts,
            },
            callOptions
          )
          .pipe(
            Effect.map((receipt) => ({
              ok: true,
              version: receipt.version,
              workspaceId: args.workspaceId,
            }))
          )
      ),
    work_retire_workspace: (args) =>
      settleJson(
        client
          .RetireWorkspace(
            args.workspaceId,
            {
              actor: owner,
              force: args.force ?? null,
              observed: {
                dirty: args.dirty,
                unpushedCommits: args.unpushedCommits,
              },
            },
            callOptions
          )
          .pipe(
            Effect.map((receipt) => ({
              ok: true,
              version: receipt.version,
              workspaceId: args.workspaceId,
            }))
          )
      ),
    work_untriaged_prs: (args) =>
      settleJson(
        client
          .UntriagedPrs(
            { repo: args.repo },
            args.after === undefined
              ? { ...callOptions, take: args.take ?? 50 }
              : { ...callOptions, after: args.after, take: args.take ?? 50 }
          )
          .pipe(
            Effect.map((page) => ({
              cursor: page.cursor,
              entries: page.entries.map((entry) => ({
                actor: entry.actor,
                at: entry.at,
                headSha: entry.headSha,
                id: entry.id,
                number: entry.number,
                repo: entry.repo,
              })),
              ok: true,
            }))
          )
      ),
  });
};

export const workRegistration = (options: WorkMcpOptions) =>
  McpServer.toolkit(workTools).pipe(
    Layer.provide(workTools.toLayer(Effect.succeed(makeWorkHandlers(options))))
  );
