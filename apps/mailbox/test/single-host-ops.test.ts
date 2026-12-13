import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Console, Effect, FileSystem, Sink, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { LaunchdAlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import { digest } from "../../../stacks/nest/digest.ts";
import { Digest } from "../../../stacks/nest/health.ts";
import { opsDigest, opsMailboxHealth } from "../../../stacks/nest/ops-read.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";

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

it.effect.prop(
  "single-host digest and ops-digest spawn only the doctor and carry no comms block",
  [StageConfig, Digest],
  ([base, facts]) =>
    Effect.gen(function* singleHost() {
      const fs = yield* FileSystem.FileSystem;

      yield* TestClock.setTime(1_800_000_000_000);
      const directory = yield* fs.makeTempDirectoryScoped();
      const calls: string[] = [];
      const lines: string[] = [];
      const console = yield* Console.Console;
      const overrides = {};

      const health = { ...facts, reasons: [], status: "ok" as const };

      const { alarm: _alarm, ...stage } = base;

      const config = {
        ...stage,
        doctor: { primary: {} },
        runtime: { ...base.runtime, RAT_KING_STATE_DIR: directory },
      };

      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("unexpected pipeline");
        }

        calls.push(command.command);

        return Effect.succeed(handle('{"status":"ok","reasons":[]}', 0));
      });

      const fleet = yield* Effect.gen(function* commands() {
        const line = yield* digest(config, () => Effect.succeed(health));

        yield* opsDigest(config, Effect.succeed(health));

        return line;
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          Console.Console,
          Object.assign(overrides, console, {
            log: (...args: readonly unknown[]) => {
              lines.push(args.join(" "));
            },
          })
        )
      );

      expect(calls).toEqual(["node"]);
      expect(JSON.parse(fleet)).not.toHaveProperty("comms");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? "")).not.toHaveProperty("comms");
      expect(JSON.parse(lines[0] ?? "")).toHaveProperty("status", "ok");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 } }
);

it.effect.prop(
  "disabled sources show as off in digest and health",
  [StageConfig, LaunchdAlarmSettings, Digest],
  ([base, alarm, facts]) =>
    Effect.gen(function* sourceOutput() {
      const fs = yield* FileSystem.FileSystem;
      const console = yield* Console.Console;
      const lines: string[] = [];
      const directory = yield* fs.makeTempDirectoryScoped();
      const health = { ...facts, reasons: [], status: "ok" as const };
      const { doctor: _doctor, ...stage } = base;

      const config = {
        ...stage,
        alarm: { ...alarm, sources: { doctor: false, receipts: false } },
        runtime: { ...base.runtime, RAT_KING_STATE_DIR: directory },
      };

      yield* TestClock.setTime(1_800_000_000_000);

      const fleet = yield* digest(config, () => Effect.succeed(health));

      const overrides = {};

      yield* Effect.all([
        opsDigest(config, Effect.succeed(health)),
        opsMailboxHealth(Effect.succeed(health), config.alarm),
      ]).pipe(
        Effect.provideService(
          Console.Console,
          Object.assign(overrides, console, {
            log: (...args: readonly unknown[]) => {
              lines.push(args.join(" "));
            },
          })
        )
      );

      const off = '"alarmSources":{"doctor":"off","receipts":"off"}';

      expect(fleet).toContain(off);
      expect(fleet).not.toContain("issuer is not configured");
      expect(lines).toEqual([
        expect.stringContaining('"issueCount"'),
        expect.stringContaining('"name":"mailbox"'),
      ]);
      expect(lines.every((line) => line.includes(off))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 } }
);
