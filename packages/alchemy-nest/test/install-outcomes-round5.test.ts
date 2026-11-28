import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Result,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  installDependencies,
  quarantineInstall,
} from "../../../stacks/nest/ship-install.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 }));

const code = Schema.Int.check(Schema.isBetween({ maximum: 125, minimum: 2 }));

const runs = { arbitrary: { runs: 12 } };

const handle = (exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>) =>
  ChildProcessSpawner.makeHandle({
    all: Stream.empty,
    exitCode,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    pid: ChildProcessSpawner.ProcessId(1),
    stderr: Stream.empty,
    stdin: Sink.drain,
    stdout: Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

const install = (input: {
  readonly offline: number | "timeout";
  readonly online: number;
  readonly old?: string;
  readonly offlineLog?: string;
  readonly onlineLog?: string;
  readonly resetFails?: boolean;
  readonly folderInPlace?: boolean;
}) =>
  Effect.gen(function* installation() {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const release = `${root}/fixture`;
    const log = `${release}.install.log`;

    if (input.folderInPlace === true) {
      yield* fs.makeDirectory(log);
    }

    if (input.old !== undefined) {
      yield* fs.writeFileString(log, input.old);
    }

    const started = yield* Deferred.make<boolean>();
    const steps: string[] = [];

    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* spawn() {
        if (!ChildProcess.isStandardCommand(command)) {
          return yield* Effect.die("expected the install child port");
        }

        const offline = command.args.includes("--offline");
        steps.push(offline ? "offline" : "online");
        const text = offline ? input.offlineLog : input.onlineLog;

        if (text !== undefined) {
          yield* fs.writeFileString(log, text, { flag: "a" });
        }

        if (offline) {
          yield* Deferred.succeed(started, true);
        }

        const exit = offline ? input.offline : input.online;

        return handle(
          exit === "timeout"
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(exit))
        );
      }).pipe(Effect.orDie)
    );

    const reset = Effect.sync(() => {
      steps.push("reset");
    }).pipe(
      Effect.andThen(
        input.resetFails === true
          ? Effect.fail(new FleetError({ reason: "fixture reset blocked" }))
          : Effect.void
      )
    );

    const fiber = yield* installDependencies({
      pnpm: "fixture-pnpm",
      release,
      reset,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.result,
      Effect.forkChild
    );

    if (input.offline === "timeout") {
      yield* Deferred.await(started);
      yield* TestClock.adjust("8 minutes");
    }

    const settled = yield* Fiber.join(fiber);

    return {
      reason: Result.isFailure(settled) ? settled.failure.reason : null,
      steps,
    };
  }).pipe(Effect.provide(NodeServices.layer));

const progress = (value: number) =>
  `Progress: resolved 100, reused 90, downloaded 10, added ${value}`;

it.effect.prop(
  "a successful offline install never attempts the online fallback",
  [code],
  ([online]) =>
    Effect.gen(function* skipFallback() {
      expect(yield* install({ offline: 0, online })).toEqual({
        reason: null,
        steps: ["offline"],
      });
    }),
  runs
);

it.effect.prop(
  "a successful fallback clears a non-timeout offline failure without resetting the checkout",
  [code],
  ([offline]) =>
    Effect.gen(function* retrySuccess() {
      expect(yield* install({ offline, online: 0 })).toEqual({
        reason: null,
        steps: ["offline", "online"],
      });
    }),
  runs
);

it.effect.prop(
  "an unavailable reset after timeout prevents online install and retains both causes",
  [n],
  ([added]) =>
    Effect.gen(function* blockedReset() {
      const failed = yield* install({
        offline: "timeout",
        offlineLog: `${progress(added)}\n`,
        online: 0,
        resetFails: true,
      });

      expect(failed.steps).toEqual(["offline", "reset"]);
      expect(failed.reason).toContain(
        `timed out after 8 min at ${progress(added)}`
      );
      expect(failed.reason).toContain(
        "clean retry unavailable: fixture reset blocked"
      );
    }),
  runs
);

it.effect.prop(
  "install refusal rejects a nonregular log before either process starts",
  [code],
  ([offline]) =>
    Effect.gen(function* invalidLog() {
      const failed = yield* install({
        folderInPlace: true,
        offline,
        online: 0,
      });

      expect(failed.steps).toEqual([]);
      expect(failed.reason).toContain(
        "offline install log unavailable: pnpm install log is not a regular file"
      );
    }),
  runs
);

it.effect.prop(
  "old progress before an attempt's starting offset is not relabeled as that attempt's progress",
  [n, code],
  ([added, offline]) =>
    Effect.gen(function* isolateLogOffsets() {
      const stale = progress(added);

      const failed = yield* install({
        offline,
        old: `${stale}\n`,
        online: offline,
        onlineLog: "ERR_PNPM_FIXTURE without extra details\n",
      });

      expect(failed.reason).not.toContain(stale);
      expect(failed.reason).toContain(
        `offline install exited ${offline} at no progress line`
      );
      expect(failed.reason).toContain("log tail: ERR_PNPM_FIXTURE");
    }),
  runs
);

it.effect.prop(
  "only the last four safe facts are included for an attempt, and its last progress is reported separately",
  [n, code],
  ([i, offline]) =>
    Effect.gen(function* recentFacts() {
      const last = progress(i);

      const failed = yield* install({
        offline,
        offlineLog: `${last}\nPackages: +101\nPackages: +102\nPackages: +103\nPackages: +104\nPackages: +105\n`,
        online: offline,
      });

      expect(failed.reason).toContain(
        `at ${last}; log tail: Packages: +102; Packages: +103; Packages: +104; Packages: +105`
      );
      expect(failed.reason).not.toContain("Packages: +101");
    }),
  runs
);

it.effect.prop(
  "structured install facts outside the trailing log byte budget are not retained",
  [n, code],
  ([i, offline]) =>
    Effect.gen(function* limitedTail() {
      const stale = progress(i);

      const failed = yield* install({
        offline,
        offlineLog: `${stale}\n${"x".repeat(16_384 + i)}\nPackages: +3\n`,
        online: offline,
      });

      expect(failed.reason).not.toContain(stale);
      expect(failed.reason).toContain(
        "at no progress line; log tail: Packages: +3"
      );
    }),
  runs
);

it.effect.prop(
  "quarantine refuses non-release names without inspecting a candidate path",
  [n],
  ([i]) =>
    Effect.gen(function* invalidRelease() {
      const fs = FileSystem.makeNoop({
        lstat: () => Effect.die("invalid name must not inspect storage"),
      });

      const refusal = yield* quarantineInstall(
        "/fixture/releases",
        `release-${i}`
      ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.flip);

      expect(refusal).toMatchObject({
        reason: "Refusing to move an unowned release path",
      });
    })
);
