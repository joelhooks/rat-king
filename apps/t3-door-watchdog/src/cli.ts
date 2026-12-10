#!/usr/bin/env node
import { openWatchdog } from "@ratking/pi-t3-door/watchdog";
import { Config, Effect, Exit, Schedule } from "effect";

const program = Effect.scoped(
  Effect.gen(function* program() {
    const path = yield* Config.String("T3_DOOR_CONFIG");

    const watchdog = yield* Effect.acquireRelease(
      Effect.sync(() => openWatchdog(path)),
      (value) => Effect.sync(value.close)
    );

    yield* watchdog.check.pipe(
      Effect.catchTag("DoorFailure", (error) =>
        Effect.logWarning(error.reason)
      ),
      Effect.repeat(Schedule.spaced("5 seconds"))
    );
  })
);

const controller = new AbortController();

process.once("SIGINT", () => {
  controller.abort();
});

process.once("SIGTERM", () => {
  controller.abort();
});

const result = await Effect.runPromiseExit(program, {
  signal: controller.signal,
});

if (Exit.isFailure(result) && !controller.signal.aborted) {
  process.stderr.write("T3 door watchdog could not start or read its ledger\n");
  process.exitCode = 1;
}
