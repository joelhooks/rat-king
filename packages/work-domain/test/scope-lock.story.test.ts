import { Story } from "@alchemy.run/domain/Story";
import { it } from "@effect/vitest";
import { Arbitrary, Layer, Schema } from "effect";
import { expect } from "vitest";

import {
  AcquireScope,
  ActiveScopes,
  canonicalScopePaths,
  ScopeAcquired,
  ScopeConflict,
  ScopeExpired,
  ScopeLock,
  ScopeLost,
  ScopePath,
  RenewScope,
  ScopeTtlMillis,
  Work,
  WorkMemory,
  workHandlers,
} from "../src/work.ts";
import { branchOf, claimOf, owners, repo, scopes } from "./fixtures.ts";

const story = Story.make(Work, {
  layer: workHandlers.pipe(Layer.provide(WorkMemory)),
});

const lock = ScopeLock.ref(repo);

const committed = Story.then;

const HalfTtl = Schema.Int.check(
  Schema.isBetween({ maximum: 7_200_000, minimum: 60_000 })
);

const Gap = Schema.Int.check(
  Schema.isBetween({ maximum: 7_200_000, minimum: 1 })
);

const acquire = (owner: 0 | 1 | 2, scope: number, ttlMillis: number) =>
  new AcquireScope({
    branch: branchOf(owner),
    claimId: claimOf(owner, scope),
    owner: owners[owner],
    paths: scopes[scope] ?? scopes[0],
    ttlMillis,
    workerType: "t3-worktree",
  });

const leaseOf = (
  owner: 0 | 1 | 2,
  scope: number,
  epoch: number,
  since: number,
  ttlMillis: number
) => ({
  branch: branchOf(owner),
  claimId: claimOf(owner, scope),
  epoch,
  owner: owners[owner],
  paths: canonicalScopePaths(scopes[scope] ?? scopes[0]),
  since,
  until: since + ttlMillis,
  workerType: "t3-worktree" as const,
});

it.effect.prop(
  "a dead holder's lease expires by alarm at its deadline, and the conflict names holder, branch, paths and expiry until then",
  [Arbitrary.schema(ScopeTtlMillis)],
  ([ttl]) => {
    const held = leaseOf(0, 0, 1, 0, ttl);

    return story(
      Story.clock(0),
      Story.when(lock, acquire(0, 0, ttl)),
      committed(lock, new ScopeAcquired({ lease: held })),
      Story.advance(ttl - 1),
      Story.when(lock, acquire(1, 1, ttl)),
      Story.rejected(
        new ScopeConflict({
          holders: [
            {
              branch: held.branch,
              epoch: 1,
              overlaps: [
                {
                  held: ScopePath.make("packages/broadcast-actor"),
                  requested: ScopePath.make(
                    "packages/broadcast-actor/src/bulk-delivery.ts"
                  ),
                },
              ],
              owner: held.owner,
              paths: held.paths,
              until: ttl,
              workerType: "t3-worktree",
            },
          ],
        })
      ),
      Story.advance(1),
      committed(lock, new ScopeExpired({ epoch: 1, until: ttl })),
      Story.when(lock, acquire(1, 1, ttl)),
      committed(lock, new ScopeAcquired({ lease: leaseOf(1, 1, 2, ttl, ttl) })),
      Story.when(
        lock,
        new RenewScope({
          claimId: claimOf(0, 0),
          epoch: 1,
          owner: owners[0],
          ttlMillis: ttl,
        })
      ),
      Story.rejected(new ScopeLost({ reason: "Unknown" }))
    );
  }
);

it.effect.prop(
  "each lease expires at its own deadline when a later disjoint lease outlives it",
  [HalfTtl, Gap],
  ([short, gap]) => {
    const long = short + gap;

    return story(
      Story.clock(0),
      Story.when(lock, acquire(0, 0, short)),
      Story.when(lock, acquire(1, 2, long)),
      Story.advance(short),
      committed(
        lock,
        new ScopeAcquired({ lease: leaseOf(0, 0, 1, 0, short) }),
        new ScopeAcquired({ lease: leaseOf(1, 2, 2, 0, long) }),
        new ScopeExpired({ epoch: 1, until: short })
      ),
      Story.view(ActiveScopes, lock, (leases) => {
        expect(leases.map(({ epoch }) => epoch)).toStrictEqual([2]);
      })
    );
  }
);

it.prop(
  "scope lease durations are bounded to one minute through four hours, inclusive",
  [Schema.Int.check(Schema.isBetween({ maximum: 60_000, minimum: 1 }))],
  ([delta]) => {
    expect(Schema.is(ScopeTtlMillis)(60_000)).toBe(true);
    expect(Schema.is(ScopeTtlMillis)(14_400_000)).toBe(true);
    expect(Schema.is(ScopeTtlMillis)(60_000 - delta)).toBe(false);
    expect(Schema.is(ScopeTtlMillis)(14_400_000 + delta)).toBe(false);
  }
);
