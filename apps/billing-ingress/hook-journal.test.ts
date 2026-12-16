// @effect-diagnostics nodeBuiltinImport:off -- A child Node process proves the lock is released when its holder dies.
import { spawn } from "node:child_process";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Arbitrary,
  Effect,
  Exit,
  FileSystem,
  Path,
  Result,
  Schema,
  Scope,
} from "effect";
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
  "every directory a journal mkdir creates, and the deepest existing ancestor, is fsynced before the directory is handed out",
  {
    existing: Arbitrary.schema(
      Schema.Array(Segment).check(Schema.isMaxLength(2))
    ),
    fresh: Arbitrary.schema(
      Schema.Array(Segment).check(Schema.isMinLength(1), Schema.isMaxLength(4))
    ),
  },
  ({ existing, fresh }) =>
    Effect.gen(function* durabilityTest() {
      const real = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const events: string[] = [];

      const base = yield* real.realPath(
        yield* real.makeTempDirectoryScoped({ prefix: "hook-journal-proof-" })
      );

      const ancestor = path.join(base, ...existing);
      yield* real.makeDirectory(ancestor, { recursive: true });
      const directory = path.join(ancestor, ...fresh);

      const spying = FileSystem.layerNoop({
        ...real,
        makeDirectory: (target, options) =>
          real.makeDirectory(target, options).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                events.push("mkdir");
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
                    events.push(target);
                  })
                )
              ),
            }))
          ),
      });

      const canonical = yield* durableDirectory(directory, "/repo").pipe(
        Effect.provide(spying)
      );

      const created = fresh.map((_, index) =>
        path.join(ancestor, ...fresh.slice(0, index + 1))
      );

      expect(canonical).toBe(directory);
      expect(events[0]).toBe("mkdir");
      expect(new Set(events.slice(1))).toEqual(new Set([...created, ancestor]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

const Step = Schema.Struct({
  contender: Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: 0 })),
  kind: Schema.Literals(["acquire", "release"]),
});

it.effect.prop(
  "contenders for the journal lock never overlap: an acquire succeeds exactly when nobody holds it",
  {
    steps: Arbitrary.schema(
      Schema.Array(Step).check(Schema.isMinLength(4), Schema.isMaxLength(30))
    ),
  },
  ({ steps }) =>
    Effect.gen(function* lockModel() {
      const fs = yield* FileSystem.FileSystem;

      const journal = yield* fs.makeTempDirectoryScoped({
        prefix: "hook-lock-proof-",
      });

      const scopes = new Map<number, Scope.Closeable>();

      for (const { contender, kind } of steps) {
        const held = scopes.get(contender);

        if (kind === "release") {
          if (held !== undefined) {
            yield* Scope.close(held, Exit.void);
            scopes.delete(contender);
          }

          continue;
        }

        if (held !== undefined) {
          continue;
        }

        const scope = yield* Scope.make();

        const outcome = yield* Effect.result(
          acquireRelayLock(journal).pipe(Scope.provide(scope))
        );

        expect(Result.isSuccess(outcome)).toBe(scopes.size === 0);

        if (Result.isSuccess(outcome)) {
          scopes.set(contender, scope);
        } else {
          yield* Scope.close(scope, Exit.void);
        }
      }

      for (const scope of scopes.values()) {
        yield* Scope.close(scope, Exit.void);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect(
  "the journal lock is held across processes and released when its holder is killed",
  () =>
    Effect.gen(function* crashTest() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const journal = yield* fs.makeTempDirectoryScoped({
        prefix: "hook-lock-crash-",
      });

      const holder = spawn(
        process.execPath,
        [
          "-e",
          `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(path.join(journal, LOCK_NAME))}); db.exec("PRAGMA busy_timeout=0"); db.exec("BEGIN EXCLUSIVE"); console.log("held"); setInterval(() => {}, 1000);`,
        ],
        { stdio: ["ignore", "pipe", "ignore"] }
      );

      yield* Effect.callback<string>((resume) => {
        holder.stdout.once("data", () => {
          resume(Effect.succeed("held"));
        });
      });

      const blocked = yield* Effect.result(
        Effect.scoped(acquireRelayLock(journal))
      );

      expect(Result.isFailure(blocked)).toBe(true);

      holder.kill("SIGKILL");

      yield* Effect.callback<string>((resume) => {
        holder.once("exit", () => {
          resume(Effect.succeed("exited"));
        });
      });

      const taken = yield* Effect.result(
        Effect.scoped(acquireRelayLock(journal))
      );

      expect(Result.isSuccess(taken)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  15_000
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
