import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, FileSystem, Path, Result, Schema } from "effect";
import { expect } from "vitest";

import { RelayFailure } from "../../stacks/nest/billing-failure.ts";
import {
  acquireRelayLock,
  durableDirectory,
  LOCK_NAME,
  noticeOnce,
} from "../../stacks/nest/hook-journal.ts";

const Segment = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,8}$/u));

it.effect.prop(
  "a new journal directory and its parent are fsynced after creation, before the directory is handed out",
  {
    segments: Arbitrary.schema(
      Schema.Array(Segment).check(Schema.isMinLength(1), Schema.isMaxLength(4))
    ),
  },
  ({ segments }) =>
    Effect.gen(function* durabilityTest() {
      const real = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const events: string[] = [];

      const base = yield* real.makeTempDirectoryScoped({
        prefix: "hook-journal-proof-",
      });

      const directory = path.join(yield* real.realPath(base), ...segments);

      const spying = FileSystem.layerNoop({
        ...real,
        makeDirectory: (target, options) =>
          real.makeDirectory(target, options).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                events.push(`mkdir ${target}`);
              })
            )
          ),
        open: (target, options) =>
          real.open(target, options).pipe(
            Effect.map((handle) => ({
              ...handle,
              sync: handle.sync.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    events.push(`sync ${target}`);
                  })
                )
              ),
            }))
          ),
      });

      const canonical = yield* durableDirectory(directory, "/repo").pipe(
        Effect.provide(spying)
      );

      expect(canonical).toBe(directory);
      expect(events).toEqual([
        `mkdir ${directory}`,
        `sync ${directory}`,
        `sync ${path.dirname(directory)}`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

it.effect.prop(
  "one relay holds the journal lock; a live holder refuses a second, a dead holder's lock is taken over",
  {
    holder: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 4_000_000, minimum: 1 }))
    ),
    holderAlive: Arbitrary.schema(Schema.Boolean),
  },
  ({ holder, holderAlive }) =>
    Effect.gen(function* lockTest() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const journal = yield* fs.makeTempDirectoryScoped({
        prefix: "hook-lock-proof-",
      });

      const lock = path.join(journal, LOCK_NAME);
      const self = holder + 1;

      const first = yield* Effect.scoped(
        Effect.gen(function* held() {
          yield* acquireRelayLock(journal, self, () => true);
          expect(yield* fs.readFileString(lock)).toBe(String(self));

          return yield* Effect.result(
            Effect.scoped(acquireRelayLock(journal, holder, () => true))
          );
        })
      );

      expect(Result.isFailure(first)).toBe(true);
      expect(yield* fs.exists(lock)).toBe(false);

      yield* fs.writeFileString(lock, String(holder));

      const second = yield* Effect.result(
        Effect.scoped(acquireRelayLock(journal, self, () => holderAlive))
      );

      expect(Result.isSuccess(second)).toBe(!holderAlive);
      expect(yield* fs.exists(lock)).toBe(holderAlive);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

const Attempt = Schema.Struct({
  day: Schema.Literals(["2026-12-16", "2026-12-17", "2026-12-18"]),
  fails: Schema.Boolean,
});

it.effect.prop(
  "a refusal notice goes out at most once per hook per day, and a failed send is retried",
  {
    attempts: Arbitrary.schema(
      Schema.Array(Attempt).check(Schema.isMinLength(1), Schema.isMaxLength(12))
    ),
  },
  ({ attempts }) =>
    Effect.gen(function* noticeTest() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "hook-notice-proof-",
      });

      const calls: string[] = [];
      const expectedCalls: string[] = [];
      const sentDays = new Set<string>();

      for (const { day, fails } of attempts) {
        const before = calls.length;
        const due = !sentDays.has(day);

        if (due) {
          expectedCalls.push(day);

          if (!fails) {
            sentDays.add(day);
          }
        }

        const outcome = yield* Effect.result(
          noticeOnce(directory, day, () =>
            Effect.suspend(() => {
              calls.push(day);

              return fails
                ? Effect.fail(new RelayFailure({ operation: "simulated" }))
                : Effect.void;
            })
          )
        );

        expect(calls.length - before).toBe(due ? 1 : 0);
        expect(Result.isFailure(outcome)).toBe(due && fails);
      }

      expect(calls).toEqual(expectedCalls);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);
