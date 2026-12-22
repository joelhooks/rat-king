import { Branch, ClaimId, Owner, RepoId, ScopePath } from "../src/work.ts";
import type { ScopePaths, WorkerType } from "../src/work.ts";

export const repo = RepoId.make("acme/widget");

export const owners = [
  Owner.make("did:web:alpha.example.invalid"),
  Owner.make("t3:thread-beta"),
  Owner.make("pi-durable:gamma"),
] as const;

export const workerTypes: readonly WorkerType[] = [
  "t3-worktree",
  "pi-durable",
  "pi-pane",
];

export const branchOf = (owner: number) => Branch.make(`worker/owner-${owner}`);

export const claimOf = (owner: number, scope: number) =>
  ClaimId.make(`claim-${owner}-${scope}`);

const paths = (...values: readonly [string, ...string[]]): ScopePaths => {
  const [first, ...rest] = values.map((value) => ScopePath.make(value));

  return first === undefined ? [ScopePath.make(values[0])] : [first, ...rest];
};

export const scopes = [
  paths("packages/broadcast-actor/**"),
  paths("packages/broadcast-actor/src/bulk-delivery.ts"),
  paths("packages/other/src"),
  paths("*"),
  paths("docs/*.md", "README.md"),
  paths("docs/guide.md"),
] as const;

const disjoint = new Set([
  "0:2",
  "0:4",
  "0:5",
  "1:2",
  "1:4",
  "1:5",
  "2:4",
  "2:5",
]);

export const scopesConflict = (left: number, right: number) =>
  !disjoint.has(`${Math.min(left, right)}:${Math.max(left, right)}`);
