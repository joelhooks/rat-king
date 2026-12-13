import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Schema } from "effect";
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
  "comms reports unreadable collector output with one fixed reason, whatever the receipt holds",
  [Schema.String],
  ([content]) =>
    Effect.gen(function* check() {
      const { fs, paths } = yield* workspace;

      yield* fs.writeFileString(paths.receipts, `!${content}\n`);
      yield* fs.makeDirectory(paths.quarantine);

      expect(yield* reasonOf(collectComms(paths, 0))).toBe(
        commsFailureReasons.parse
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
