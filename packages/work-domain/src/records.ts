/* oxlint-disable eslint/max-classes-per-file, eslint/no-redeclare -- Shared rejections and Schema types form the work record vocabulary. */
import { Rejection } from "@alchemy.run/domain";
import { Schema } from "effect";

export const RepoId = Schema.String.check(
  Schema.isPattern(
    /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u
  )
).pipe(Schema.brand("RepoId"));

export type RepoId = typeof RepoId.Type;

export const Owner = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:@/%+=-]{0,255}$/u)
).pipe(Schema.brand("WorkOwner"));

export type Owner = typeof Owner.Type;

export const WorkerType = Schema.Literals([
  "t3-worktree",
  "pi-durable",
  "pi-pane",
]);

export type WorkerType = typeof WorkerType.Type;

export const Branch = Schema.String.check(
  Schema.isPattern(/^(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9][A-Za-z0-9._/+-]{0,254}$/u)
).pipe(Schema.brand("Branch"));

export type Branch = typeof Branch.Type;

export const ClaimId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u)
).pipe(Schema.brand("ScopeClaimId"));

export type ClaimId = typeof ClaimId.Type;

export const Epoch = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Millis = Schema.Int;

export const Text = Schema.NonEmptyString.check(Schema.isMaxLength(4096));

export const GitSha = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u)
).pipe(Schema.brand("GitSha"));

export type GitSha = typeof GitSha.Type;

export class WorkUnavailable extends Rejection("WorkUnavailable", {
  cause: Schema.Defect(),
  operation: Schema.Literals([
    "recordWorkspace",
    "recordPr",
    "orphanedWorkspaces",
    "untriagedPrs",
  ]),
}) {}

export class InvalidWorkCursor extends Rejection("InvalidWorkCursor", {}) {}
