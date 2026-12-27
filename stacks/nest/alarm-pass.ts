import { Clock, Console, Effect, Fiber, Predicate } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { AlarmHeartbeat } from "./alarm-heartbeat.ts";
import { alarmFailure, alarmStep } from "./alarm-heartbeat.ts";
import type { AlarmRefused } from "./alarm-refusal.ts";
import { FleetError } from "./stage-config.ts";

export const ALARM_INTERVAL_MS = 60_000;

export const ALARM_CYCLE_DEADLINE_MS = 5 * ALARM_INTERVAL_MS;

interface AlarmCycleStatus {
  outcome: (typeof AlarmHeartbeat.Type)["outcome"];
}

export const alarmCycleStatus = (): AlarmCycleStatus => ({ outcome: "ok" });

const OUTAGE = "Alarm notifications unavailable";

const recordOutage = (status: AlarmCycleStatus) => {
  if (status.outcome === "ok") {
    status.outcome = OUTAGE;
  }
};

export const recordDirectoryFault = (status: AlarmCycleStatus) => {
  if (
    status.outcome === "ok" ||
    status.outcome === "Alarm step notifications.prepare failed (FleetError)"
  ) {
    status.outcome = OUTAGE;
  }
};

export const recordWorkFailure = (
  status: AlarmCycleStatus,
  failure: FleetError
) => {
  const outcome = alarmFailure(failure);

  if (
    status.outcome !== OUTAGE ||
    outcome !== "Alarm step cycle failed (TimeoutError)"
  ) {
    status.outcome = outcome;
  }

  return outcome;
};

export const alarmDeliveryRetry = () => {
  const delays = new Map<string, { at: number; delay: number }>();

  const unavailable = new FleetError({ reason: OUTAGE });

  return <R>(
    status: AlarmCycleStatus,
    recipient: string,
    send: Effect.Effect<void, FleetError | AlarmRefused, R>
  ) =>
    Effect.gen(function* attemptDelivery() {
      const now = yield* Clock.currentTimeMillis;
      const prior = delays.get(recipient);

      if (prior !== undefined && now < prior.at) {
        return yield* unavailable;
      }

      delays.delete(recipient);

      return yield* send.pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (
              Predicate.isTagged(error, "FleetError") &&
              error.reason === unavailable.reason
            ) {
              const delay = Math.min(
                (prior?.delay ?? ALARM_INTERVAL_MS / 2) * 2,
                4 * ALARM_INTERVAL_MS
              );

              delays.set(recipient, { at: now + delay, delay });
            }
          })
        )
      );
    }).pipe(
      Effect.catchTag("FleetError", (failure) => {
        if (failure.reason === unavailable.reason) {
          recordOutage(status);

          return Effect.fail(failure);
        }

        return alarmStep("notifications.send", Effect.fail(failure)).pipe(
          Effect.tapError((fault) =>
            Effect.sync(() => {
              status.outcome = alarmFailure(fault);
            })
          )
        );
      })
    );
};

interface DeadlineEvidence {
  readonly ms: number;
  readonly pending: string;
}

const exitOnDeadline = ({ ms, pending }: DeadlineEvidence) =>
  Effect.callback<null>((resume) => {
    try {
      process.stderr.write(
        `${JSON.stringify({ alarm: "cycle-deadline", ms, pending })}\n`,
        () => {
          resume(Effect.succeed(null));
        }
      );
    } catch {
      resume(Effect.succeed(null));
    }
  }).pipe(
    Effect.timeoutOption("250 millis"),
    Effect.andThen(Effect.sync(() => process.exit(1))),
    Effect.uninterruptible
  );

export const sendSystemdWatchdog = (socket: string) =>
  Effect.gen(function* notify() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const child = yield* spawner.spawn(
      ChildProcess.make("/usr/bin/systemd-notify", ["WATCHDOG=1"], {
        env: { NOTIFY_SOCKET: socket },
        forceKillAfter: "250 millis",
        killSignal: "SIGKILL",
        stderr: "ignore",
        stdin: "ignore",
        stdout: "ignore",
      })
    );

    return (yield* child.exitCode) === 0;
  }).pipe(
    Effect.scoped,
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => false),
    Effect.flatMap((ok) =>
      ok
        ? Effect.void
        : Console.error('{"alarm":"watchdog-notify-unavailable"}')
    )
  );

const RECIPIENTS_NANOS = 6n * 3_600_000_000_000n;

export const alarmCycleReporter = (
  write: (line: string) => Effect.Effect<void> = Console.info
) => {
  let last: bigint | undefined;

  return Effect.fn("Alarm.reportCycle")(function* report(started: bigint) {
    const now = yield* Clock.monotonicTimeNanos;
    const nanosPerMillis = 1_000_000n;

    if (
      last !== undefined &&
      (now - last) / nanosPerMillis < ALARM_INTERVAL_MS
    ) {
      return;
    }

    last = now;

    yield* write(
      JSON.stringify({
        alarm: "cycle",
        ms: Number((now - started) / nanosPerMillis),
      })
    );
  });
};

export const alarmRecipientReporter = (
  names: readonly string[],
  write: (line: string) => Effect.Effect<void> = Console.info
) => {
  let last: bigint | undefined;

  return Effect.fn("Alarm.reportRecipients")(function* report() {
    const now = yield* Clock.monotonicTimeNanos;

    if (last !== undefined && now - last < RECIPIENTS_NANOS) {
      return;
    }

    last = now;

    yield* write(JSON.stringify({ alarm: "recipients", names }));
  });
};

export const runAlarmWork = <A, E, R>(
  work: Effect.Effect<A, E, R>,
  onFailure: (failure: FleetError) => Effect.Effect<void>
) =>
  alarmStep("cycle", work.pipe(Effect.timeout("55 seconds"))).pipe(
    Effect.matchEffect({ onFailure, onSuccess: Effect.succeed })
  );

export const runAlarmPass = <E, R, N, F = never>(
  cycle: (track: (pending: string) => void) => Effect.Effect<boolean, E, R>,
  options: {
    readonly notifySocket: string | undefined;
    readonly notify: (socket: string) => Effect.Effect<void, never, N>;
    readonly onDeadline?: (
      evidence: DeadlineEvidence
    ) => Effect.Effect<never, F>;
  }
) => {
  const { notifySocket, notify, onDeadline = exitOnDeadline } = options;

  return Effect.gen(function* supervisePass() {
    let pending = "preflight";

    const worker = yield* cycle((step) => {
      pending = step;
    }).pipe(Effect.forkChild);

    const completed = yield* Fiber.join(worker).pipe(
      Effect.timeoutOrElse({
        duration: ALARM_CYCLE_DEADLINE_MS,
        orElse: () => onDeadline({ ms: ALARM_CYCLE_DEADLINE_MS, pending }),
      })
    );

    if (completed && notifySocket !== undefined && notifySocket !== "") {
      yield* notify(notifySocket);
    }

    return completed;
  });
};
