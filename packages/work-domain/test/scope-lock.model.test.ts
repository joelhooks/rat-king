import { make } from "@alchemy.run/domain/InMemory";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Layer, Option, Result, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { assert, expect } from "vitest";

import {
  AcquireScope,
  ActiveScopes,
  ReleaseScope,
  RenewScope,
  ScopeLock,
  scopePathsOverlap,
  Work,
  WorkMemory,
  workHandlers,
} from "../src/work.ts";
import type { ScopeLease } from "../src/work.ts";
import {
  branchOf,
  claimOf,
  owners,
  repo,
  scopes,
  scopesConflict,
  workerTypes,
} from "./fixtures.ts";

const OwnerIndex = Schema.Literals([0, 1, 2]);

const ScopeIndex = Schema.Literals([0, 1, 2, 3, 4, 5]);

const Minutes = Schema.Literals([1, 2, 5]);

const Step = Schema.Union([
  Schema.Struct({
    minutes: Minutes,
    op: Schema.Literal("acquire"),
    owner: OwnerIndex,
    scope: ScopeIndex,
  }),
  Schema.Struct({
    minutes: Minutes,
    op: Schema.Literal("renew"),
    owner: OwnerIndex,
    scope: ScopeIndex,
  }),
  Schema.Struct({
    op: Schema.Literal("release"),
    owner: OwnerIndex,
    scope: ScopeIndex,
  }),
  Schema.Struct({
    op: Schema.Literal("steal"),
    owner: OwnerIndex,
    scope: ScopeIndex,
  }),
  Schema.Struct({
    minutes: Schema.Literals([0, 1, 2, 3]),
    op: Schema.Literal("advance"),
  }),
]);

type ScopeStep = typeof Step.Type;

const History = Schema.Array(Step).check(
  Schema.isMinLength(16),
  Schema.isMaxLength(40)
);

const minute = 60_000;

interface ModelLease {
  readonly epoch: number;
  readonly owner: number;
  readonly scope: number;
  until: number;
}

interface Model {
  clock: number;
  leases: ModelLease[];
  nextEpoch: number;
}

const visible = (leases: readonly ScopeLease[]) =>
  leases
    .map(({ epoch, owner, until }) => ({ epoch, owner, until }))
    .toSorted((left, right) => left.epoch - right.epoch);

const expected = (model: Model) =>
  model.leases
    .map(({ epoch, owner, until }) => ({ epoch, owner: owners[owner], until }))
    .toSorted((left, right) => left.epoch - right.epoch);

const overlapping = (leases: readonly ScopeLease[]) =>
  leases.some((left, index) =>
    leases
      .slice(index + 1)
      .some((right) =>
        left.paths.some((held) =>
          right.paths.some((other) => scopePathsOverlap(held, other))
        )
      )
  );

it.effect.prop(
  "scope leases stay exclusive across acquire, renew, release, theft and alarm expiry",
  [Arbitrary.schema(History)],
  ([history]) => {
    const time = { now: 0 };

    const { control, layer } = make({ manual: true, now: () => time.now });

    const world = Work.layer(workHandlers).pipe(
      Layer.provide(Layer.mergeAll(layer, WorkMemory))
    );

    return Effect.gen(function* checkScopeLocks() {
      const locks = yield* ScopeLock;
      const active = yield* ActiveScopes;
      const context = yield* Effect.context();

      const acquire = (
        model: Model,
        step: Extract<ScopeStep, { readonly op: "acquire" }>
      ) =>
        Effect.gen(function* acquireStep() {
          const until = model.clock + step.minutes * minute;

          const same = model.leases.find(
            (lease) => lease.owner === step.owner && lease.scope === step.scope
          );

          const conflicts = model.leases.filter(
            (lease) => lease !== same && scopesConflict(lease.scope, step.scope)
          );

          const result = yield* locks
            .send(
              repo,
              new AcquireScope({
                branch: branchOf(step.owner),
                claimId: claimOf(step.owner, step.scope),
                owner: owners[step.owner],
                paths: scopes[step.scope],
                ttlMillis: step.minutes * minute,
                workerType: workerTypes[step.owner] ?? "pi-pane",
              })
            )
            .pipe(Effect.result);

          if (conflicts.length > 0) {
            assert(Result.isFailure(result), "Overlapping scope was granted");

            expect(
              result.failure.holders
                .map(({ epoch, owner, until: deadline }) => ({
                  epoch,
                  owner,
                  until: deadline,
                }))
                .toSorted((left, right) => left.epoch - right.epoch)
            ).toStrictEqual(expected({ ...model, leases: conflicts }));

            return;
          }

          assert(Result.isSuccess(result), "Disjoint scope was refused");
          const { lease } = result.success.reply;

          if (same === undefined) {
            model.leases.push({
              epoch: model.nextEpoch,
              owner: step.owner,
              scope: step.scope,
              until,
            });

            expect(lease).toMatchObject({
              branch: branchOf(step.owner),
              claimId: claimOf(step.owner, step.scope),
              epoch: model.nextEpoch,
              until,
            });

            model.nextEpoch += 1;

            return;
          }

          same.until = Math.max(same.until, until);
          expect(lease).toMatchObject({ epoch: same.epoch, until: same.until });
        });

      const renew = (
        model: Model,
        step: Extract<ScopeStep, { readonly op: "renew" }>
      ) =>
        Effect.gen(function* renewStep() {
          const lease = model.leases.find(
            ({ owner, scope }) => owner === step.owner && scope === step.scope
          );

          const sent = locks.send(
            repo,
            new RenewScope({
              claimId: claimOf(step.owner, step.scope),
              epoch: lease?.epoch ?? model.nextEpoch + 100,
              owner: owners[step.owner],
              ttlMillis: step.minutes * minute,
            })
          );

          if (lease === undefined) {
            const lost = yield* Effect.flip(sent);
            expect(lost.reason).toBe("Unknown");

            return;
          }

          yield* sent;
          lease.until = Math.max(
            lease.until,
            model.clock + step.minutes * minute
          );
        });

      const release = (
        model: Model,
        step: Extract<ScopeStep, { readonly op: "release" | "steal" }>
      ) =>
        Effect.gen(function* releaseStep() {
          const theft = step.op === "steal";

          const lease = model.leases.find(
            ({ owner, scope }) =>
              scope === step.scope && (owner === step.owner) !== theft
          );

          const sent = locks.send(
            repo,
            new ReleaseScope({
              claimId: claimOf(step.owner, step.scope),
              epoch: lease?.epoch ?? model.nextEpoch + 100,
              owner: owners[step.owner],
            })
          );

          if (theft && lease !== undefined) {
            const lost = yield* Effect.flip(sent);
            expect(lost.reason).toBe("CredentialMismatch");

            return;
          }

          const receipt = yield* sent;
          expect(receipt.events).toHaveLength(lease === undefined ? 0 : 1);
          model.leases = model.leases.filter((held) => held !== lease);
        });

      const command = (step: ScopeStep): AsyncCommand<Model, typeof locks> => ({
        check: () => true,
        // oxlint-disable-next-line typescript/promise-function-async -- fast-check requires a Promise; Effect owns the operation.
        run: (model) =>
          // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- fast-check AsyncCommand requires a Promise at this test boundary.
          Effect.runPromiseWith(context)(
            Effect.gen(function* run() {
              if (step.op === "advance") {
                model.clock += step.minutes * minute;
                time.now = model.clock;
                model.leases = model.leases.filter(
                  ({ until }) => until > model.clock
                );
              } else if (step.op === "acquire") {
                yield* acquire(model, step);
              } else if (step.op === "renew") {
                yield* renew(model, step);
              } else {
                yield* release(model, step);
              }

              yield* control.drain;
              const state = yield* locks.get(repo);
              expect(visible(state.leases)).toStrictEqual(expected(model));
              expect(overlapping(state.leases)).toBe(false);
              const view = yield* active.get(ScopeLock.ref(repo));

              expect(Option.getOrElse(view, () => [])).toStrictEqual(
                state.leases
              );
            })
          ),
        toString: () => JSON.stringify(step),
      });

      // oxlint-disable-next-line typescript/promise-function-async -- Effect.promise owns the fast-check Promise.
      yield* Effect.promise(() =>
        asyncModelRun(
          () => ({
            model: { clock: 0, leases: [], nextEpoch: 1 } satisfies Model,
            real: locks,
          }),
          history.map(command)
        )
      );
    }).pipe(Effect.provide(world));
  },
  { arbitrary: { runs: 300 }, timeout: 60_000 }
);
