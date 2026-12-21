/* oxlint-disable eslint/max-classes-per-file, eslint/no-redeclare -- ScopeLock schemas, commands, events and rejections form one contract. */
import { Aggregate, Command, Event, Rejection } from "@alchemy.run/domain";
import { DateTime, Match, Predicate, Schema } from "effect";

import {
  Branch,
  ClaimId,
  Epoch,
  Millis,
  Owner,
  RepoId,
  WorkerType,
} from "./records.ts";
import {
  canonicalScopePaths,
  sameScopePaths,
  scopeOverlaps,
  ScopePath,
  ScopePaths,
} from "./scope-path.ts";

export const ScopeTtlMillis = Schema.Int.check(
  Schema.isBetween({ maximum: 14_400_000, minimum: 60_000 })
);

export const ScopeLease = Schema.Struct({
  branch: Branch,
  claimId: ClaimId,
  epoch: Epoch,
  owner: Owner,
  paths: ScopePaths,
  since: Millis,
  until: Millis,
  workerType: WorkerType,
});

export type ScopeLease = typeof ScopeLease.Type;

const ScopeOverlap = Schema.Struct({ held: ScopePath, requested: ScopePath });

export const ScopeHolder = Schema.Struct({
  branch: Branch,
  epoch: Epoch,
  overlaps: Schema.NonEmptyArray(ScopeOverlap),
  owner: Owner,
  paths: ScopePaths,
  until: Millis,
  workerType: WorkerType,
});

export type ScopeHolder = typeof ScopeHolder.Type;

export class ScopeConflict extends Rejection("ScopeConflict", {
  holders: Schema.NonEmptyArray(ScopeHolder),
}) {}

export class ScopeLost extends Rejection("ScopeLost", {
  reason: Schema.Literals(["Unknown", "Expired", "CredentialMismatch"]),
}) {}

export class ScopeAcquired extends Event("ScopeAcquired", {
  lease: ScopeLease,
}) {}

export class ScopeRenewed extends Event("ScopeRenewed", {
  epoch: Epoch,
  until: Millis,
}) {}

export class ScopeReleased extends Event("ScopeReleased", { epoch: Epoch }) {}

export class ScopeExpired extends Event("ScopeExpired", {
  epoch: Epoch,
  until: Millis,
}) {}

const Credential = { claimId: ClaimId, epoch: Epoch, owner: Owner };

export class AcquireScope extends Command("AcquireScope", {
  events: [ScopeExpired, ScopeAcquired, ScopeRenewed],
  input: {
    branch: Branch,
    claimId: ClaimId,
    owner: Owner,
    paths: ScopePaths,
    ttlMillis: ScopeTtlMillis,
    workerType: WorkerType,
  },
  rejects: [ScopeConflict],
  reply: { lease: Schema.NullOr(ScopeLease) },
  target: RepoId,
}) {}

export class RenewScope extends Command("RenewScope", {
  events: [ScopeRenewed],
  input: { ...Credential, ttlMillis: ScopeTtlMillis },
  rejects: [ScopeLost],
  target: RepoId,
}) {}

export class ReleaseScope extends Command("ReleaseScope", {
  events: [ScopeReleased],
  input: Credential,
  rejects: [ScopeLost],
  target: RepoId,
}) {}

export class ExpireStaleScopes extends Command("ExpireStaleScopes", {
  events: [ScopeExpired],
  input: {},
  target: RepoId,
}) {}

const ScopeLockState = Schema.Struct({
  leases: Schema.Array(ScopeLease),
  nextEpoch: Epoch,
});

export type ScopeLockState = typeof ScopeLockState.Type;

type ScopeEvent = ScopeAcquired | ScopeRenewed | ScopeReleased | ScopeExpired;

export const foldLeases = (
  leases: readonly ScopeLease[],
  event: ScopeEvent
): readonly ScopeLease[] => {
  const drop = ({ epoch }: ScopeReleased | ScopeExpired) =>
    leases.filter((lease) => lease.epoch !== epoch);

  return Match.value(event).pipe(
    Match.tagsExhaustive({
      ScopeAcquired: ({ lease }) => [...leases, lease],
      ScopeExpired: drop,
      ScopeReleased: drop,
      ScopeRenewed: ({ epoch, until }) =>
        leases.map((lease) =>
          lease.epoch === epoch ? { ...lease, until } : lease
        ),
    })
  );
};

export const liveLeases = (leases: readonly ScopeLease[], at: number) =>
  leases.filter(({ until }) => until > at);

const evolveLeases = (state: ScopeLockState, event: ScopeEvent) => ({
  leases: foldLeases(state.leases, event),
  nextEpoch: Predicate.isTagged(event, "ScopeAcquired")
    ? event.lease.epoch + 1
    : state.nextEpoch,
});

const expiriesAt = (leases: readonly ScopeLease[], at: number) =>
  leases.flatMap(({ epoch, until }) =>
    until <= at ? [new ScopeExpired({ epoch, until })] : []
  );

const holderOf = (
  lease: ScopeLease,
  requested: ScopePaths
): readonly ScopeHolder[] => {
  const [first, ...rest] = scopeOverlaps(lease.paths, requested);

  if (first === undefined) {
    return [];
  }

  const { branch, epoch, owner, paths, until, workerType } = lease;

  return [
    {
      branch,
      epoch,
      overlaps: [first, ...rest],
      owner,
      paths,
      until,
      workerType,
    },
  ];
};

const leaseFor = (
  state: ScopeLockState,
  epoch: number,
  credential: { readonly owner: Owner; readonly claimId: ClaimId },
  at: number
) => {
  const lease = state.leases.find((held) => held.epoch === epoch);

  if (lease === undefined) {
    return new ScopeLost({ reason: "Unknown" });
  }

  if (lease.until <= at) {
    return new ScopeLost({ reason: "Expired" });
  }

  if (
    lease.owner !== credential.owner ||
    lease.claimId !== credential.claimId
  ) {
    return new ScopeLost({ reason: "CredentialMismatch" });
  }

  return lease;
};

export class ScopeLock extends Aggregate("ScopeLock", {
  commands: [AcquireScope, RenewScope, ReleaseScope, ExpireStaleScopes],
  decide: {
    AcquireScope: (state, request, { now }) => {
      const at = DateTime.toEpochMillis(now);
      const paths = canonicalScopePaths(request.paths);
      const live = liveLeases(state.leases, at);
      const expiries = expiriesAt(state.leases, at);
      const until = at + request.ttlMillis;

      const same = live.find(
        (lease) =>
          lease.owner === request.owner &&
          lease.branch === request.branch &&
          sameScopePaths(lease.paths, paths)
      );

      const [first, ...rest] = live
        .filter((lease) => lease !== same)
        .flatMap((lease) => holderOf(lease, paths));

      if (first !== undefined) {
        return new ScopeConflict({ holders: [first, ...rest] });
      }

      if (same !== undefined) {
        return [
          ...expiries,
          new ScopeRenewed({
            epoch: same.epoch,
            until: Math.max(same.until, until),
          }),
        ];
      }

      return [
        ...expiries,
        new ScopeAcquired({
          lease: {
            branch: request.branch,
            claimId: request.claimId,
            epoch: state.nextEpoch,
            owner: request.owner,
            paths,
            since: at,
            until,
            workerType: request.workerType,
          },
        }),
      ];
    },
    ExpireStaleScopes: (state, _, { now }) =>
      expiriesAt(state.leases, DateTime.toEpochMillis(now)),
    ReleaseScope: (state, credential) => {
      const lease = state.leases.find(
        ({ epoch }) => epoch === credential.epoch
      );

      if (lease === undefined) {
        return [];
      }

      if (
        lease.owner !== credential.owner ||
        lease.claimId !== credential.claimId
      ) {
        return new ScopeLost({ reason: "CredentialMismatch" });
      }

      return [new ScopeReleased({ epoch: lease.epoch })];
    },
    RenewScope: (state, request, { now }) => {
      const at = DateTime.toEpochMillis(now);
      const lease = leaseFor(state, request.epoch, request, at);

      if (Predicate.isTagged(lease, "ScopeLost")) {
        return lease;
      }

      const until = at + request.ttlMillis;

      return until > lease.until
        ? [new ScopeRenewed({ epoch: lease.epoch, until })]
        : [];
    },
  },
  evolve: {
    ScopeAcquired: evolveLeases,
    ScopeExpired: evolveLeases,
    ScopeReleased: evolveLeases,
    ScopeRenewed: evolveLeases,
  },
  id: RepoId,
  initial: { leases: [], nextEpoch: 1 },
  reply: {
    AcquireScope: ({ leases }, events) => {
      const granted = events.findLast(
        (event): event is ScopeAcquired | ScopeRenewed =>
          Predicate.isTagged(event, "ScopeAcquired") ||
          Predicate.isTagged(event, "ScopeRenewed")
      );

      const epoch = Predicate.isTagged(granted, "ScopeAcquired")
        ? granted.lease.epoch
        : granted?.epoch;

      return {
        lease: leases.find((lease) => lease.epoch === epoch) ?? null,
      };
    },
  },
  state: ScopeLockState,
}) {}
