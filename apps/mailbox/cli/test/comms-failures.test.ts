import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Effect,
  Fiber,
  FileSystem,
  PlatformError,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  collectComms,
  commsFailureReasons,
} from "../../../../stacks/nest/comms.ts";

const workspace = Effect.gen(function* workspace() {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();

  return {
    fs,
    paths: { quarantine: `${dir}/quarantine`, receipts: `${dir}/receipts` },
  };
});

const reasonOf = (effect: ReturnType<typeof collectComms>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason)
  );

const handle = (output: string, code: number) => {
  const stdout = Stream.succeed(new TextEncoder().encode(output));

  return ChildProcessSpawner.makeHandle({
    all: stdout,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    pid: ChildProcessSpawner.ProcessId(1),
    stderr: Stream.empty,
    stdin: Sink.drain,
    stdout,
    unref: Effect.succeed(Effect.void),
  });
};

const withSpawner = (
  spawn: Parameters<typeof ChildProcessSpawner.make>[0],
  effect: ReturnType<typeof collectComms>
) =>
  effect.pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(spawn)
    )
  );

const Value = Schema.String.check(Schema.isMinLength(8));

const exitReasons = new Map([
  [3, commsFailureReasons.receiptsMissing],
  [4, commsFailureReasons.quarantineMissing],
  [5, commsFailureReasons.receiptsPermission],
  [6, commsFailureReasons.receiptsCorrupt],
]);

it.effect(
  "comms names a missing receipts file and a missing quarantine directory, and still counts when both exist",
  () =>
    Effect.gen(function* check() {
      const { fs, paths } = yield* workspace;

      expect(yield* reasonOf(collectComms(paths, 0))).toBe(
        commsFailureReasons.receiptsMissing
      );

      yield* fs.writeFileString(
        paths.receipts,
        `${JSON.stringify({ at: "2026-12-13T00:00:00Z" })}\n`
      );

      expect(yield* reasonOf(collectComms(paths, 0))).toBe(
        commsFailureReasons.quarantineMissing
      );

      yield* fs.makeDirectory(paths.quarantine);

      expect(yield* collectComms(paths, 0)).toEqual({
        fallbacks: 0,
        lost: 0,
        quarantined: 0,
        sent: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "comms reports a corrupt receipts line as an unreadable receipts file, whatever the line holds",
  [Schema.String],
  ([content]) =>
    Effect.gen(function* check() {
      const { fs, paths } = yield* workspace;

      yield* fs.writeFileString(paths.receipts, `!${content}\n`);
      yield* fs.makeDirectory(paths.quarantine);

      expect(yield* reasonOf(collectComms(paths, 0))).toBe(
        commsFailureReasons.receiptsCorrupt
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect("comms names a collector that never finishes as a timeout", () =>
  Effect.gen(function* check() {
    const { paths } = yield* workspace;

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const fifo = yield* spawner.spawn(
      ChildProcess.make("mkfifo", [paths.receipts], { stdin: "ignore" })
    );

    expect(yield* fifo.exitCode).toBe(0);

    const child = yield* reasonOf(collectComms(paths, 0, "receipts")).pipe(
      Effect.forkScoped
    );

    yield* TestClock.adjust("90 seconds");

    expect(yield* Fiber.join(child)).toBe(commsFailureReasons.timeout);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "comms maps every collector exit code to a fixed reason that carries no path or host",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 1 })),
    Schema.Boolean,
    Value,
    Value,
  ],
  ([code, remote, path, host]) =>
    Effect.gen(function* check() {
      const paths = { quarantine: `/${path}/q`, receipts: `/${path}/r` };

      const reason = yield* reasonOf(
        withSpawner(
          () => Effect.succeed(handle("", code)),
          collectComms(remote ? { ...paths, ssh: host } : paths, 0)
        )
      );

      const expected =
        code === 255 && remote
          ? commsFailureReasons.ssh
          : (exitReasons.get(code) ?? commsFailureReasons.exit);

      expect(reason).toBe(expected);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 40 } }
);

it.effect.prop(
  "comms names broken collector frames and a collector that cannot start, without echoing what it saw",
  [Schema.String, Value],
  ([output, path]) =>
    Effect.gen(function* check() {
      const paths = { quarantine: `/${path}/q`, receipts: `/${path}/r` };

      const broken = yield* reasonOf(
        withSpawner(
          () => Effect.succeed(handle(`!${output}\n`, 0)),
          collectComms(paths, 0)
        )
      );

      const unstarted = yield* reasonOf(
        withSpawner(
          () =>
            Effect.fail(
              PlatformError.badArgument({
                description: `spawn failed for ${path}`,
                method: "spawn",
                module: "ChildProcess",
              })
            ),
          collectComms(paths, 0)
        )
      );

      expect({ broken, unstarted }).toEqual({
        broken: commsFailureReasons.parse,
        unstarted: commsFailureReasons.start,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);
