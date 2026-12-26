import { it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { expect } from "vitest";

import { AlarmHeartbeat } from "../../../stacks/nest/alarm-heartbeat-schema.ts";
import { shippedDrift } from "../../../stacks/nest/runner-drift.ts";
import type { RestartEvent } from "../../../stacks/nest/ship-config.ts";
import {
  redactStderrExcerpt,
  sanitizeCandidateStderr,
} from "../../../stacks/nest/ship-diagnostics.ts";
import {
  deployOutcome,
  observeRestart,
  observedRestartEvent,
  restartOutcome,
} from "../../../stacks/nest/ship-observation.ts";

const integer = (min: number, max: number) =>
  Schema.Int.check(Schema.isBetween({ maximum: max, minimum: min }));

const count = integer(1, 1000);

const start = (pid: number, enteredMicros: number, exitedMicros = 0) => ({
  active: true,
  enteredMicros,
  exitedMicros,
  pid,
});

const event = (
  fields: Partial<typeof RestartEvent.Type> = {}
): typeof RestartEvent.Type => ({
  durationSeconds: 0,
  phase: "completed",
  restarted: false,
  ...fields,
});

it.prop(
  "reusing a PID does not mask a changed process start",
  [count, count],
  ([pid, us]) => {
    expect(observeRestart(start(pid, us), start(pid, us + 1, us))).toEqual({
      durationSeconds: 0.000001,
      restarted: true,
    });
  }
);

it.prop(
  "a new PID proves a restart even at the same start timestamp",
  [count, count],
  ([pid, us]) => {
    expect(observeRestart(start(pid, us), start(pid + 1, us))).toEqual({
      durationSeconds: null,
      restarted: true,
    });
  }
);

it.prop(
  "a healthy process snapshot cannot establish a restart without the preceding observation",
  [count, count],
  ([pid, at]) => {
    expect(observeRestart(null, start(pid, at))).toEqual({
      durationSeconds: null,
      restarted: null,
    });
  }
);

it.prop(
  "an unchanged process reports zero downtime regardless of unrelated exit metadata",
  [count, count, count],
  ([pid, us, priorExit]) => {
    expect(observeRestart(start(pid, us), start(pid, us, priorExit))).toEqual({
      durationSeconds: 0,
      restarted: false,
    });
  }
);

it.prop(
  "missing or inactive new process evidence cannot claim a restart",
  [count, count, Schema.Literals(["missing", "inactive", "pid", "start"])],
  ([pid, us, fault]) => {
    const after =
      fault === "missing"
        ? null
        : {
            active: fault !== "inactive",
            enteredMicros: fault === "start" ? 0 : us + 1,
            exitedMicros: us,
            pid: fault === "pid" ? 0 : pid + 1,
          };

    expect(observeRestart(start(pid, us), after)).toEqual({
      durationSeconds: null,
      restarted: null,
    });
  }
);

it.prop(
  "reversed exit/start timestamps leave duration unknown without erasing a proven restart",
  [count, count],
  ([pid, us]) => {
    expect(
      observeRestart(start(pid, us), start(pid + 1, us + 1, us + 2))
    ).toEqual({ durationSeconds: null, restarted: true });
  }
);

it.prop(
  "observed deferral preserves its retry deadline without inventing a completed gate",
  [count, count],
  ([pid, retryAt]) => {
    const process = start(pid, pid);

    const projected = observedRestartEvent(
      [event({ phase: "deferred", retryAt })],
      process,
      process
    );

    expect(projected).toMatchObject({
      observation: { durationSeconds: 0, restarted: false },
      phase: "deferred",
      retryAt,
    });
  }
);

it.prop(
  "the most recent process observation supersedes older measurements and all claimed durations",
  [count, count],
  ([before, after]) => {
    const events = [
      event({ observation: { durationSeconds: before, restarted: true } }),
      event({ observation: { durationSeconds: after, restarted: false } }),
      event({ durationSeconds: 10_000, restarted: true }),
    ];

    expect(restartOutcome(events)).toEqual({
      celldRestarted: false,
      restartSeconds: after,
    });
  }
);

it.prop(
  "an uncertain final gate hides aggregate duration but does not erase a previously proven restart",
  [count, Schema.Boolean],
  ([durationSeconds, restarted]) => {
    const events = [
      event({ durationSeconds, restarted }),
      event({ durationSeconds, restarted: null }),
    ];

    expect(restartOutcome(events)).toEqual({
      celldRestarted: restarted ? true : null,
      restartSeconds: null,
    });
  }
);

it.prop(
  "confirmed gate durations are additive even if only one gate actually restarted",
  [count, count],
  ([a, b]) => {
    expect(
      restartOutcome([
        event({ durationSeconds: a, restarted: true }),
        event({ durationSeconds: b }),
      ])
    ).toEqual({ celldRestarted: true, restartSeconds: a + b });
  }
);

it.prop(
  "a nonzero deploy with multiple deferrals uses the newest deferral's retry time, not the final gate's",
  [count, count],
  ([code, retryAt]) => {
    const events = [
      event({ phase: "deferred", retryAt: retryAt - 1 }),
      event({ phase: "deferred", retryAt }),
      event({ retryAt: retryAt + 1 }),
    ];

    expect(deployOutcome(code, events)).toMatchObject({
      result: "deferred",
      retryAt,
    });
  }
);

it.prop(
  "a successfully exited deploy clears an earlier deferral and its retry deadline",
  [count],
  ([retryAt]) => {
    expect(
      deployOutcome(0, [event({ phase: "deferred", retryAt }), event()])
    ).toEqual({
      celldRestarted: false,
      restartReason: "celld unchanged; not restarted",
      restartSeconds: 0,
      result: "success",
    });
  }
);

it.prop(
  "every declared operator override survives following gates that do not declare one, each named once",
  [count],
  ([n]) => {
    const override = `operator authorization ${n}`;
    expect(
      deployOutcome(n, [
        event({ override: "older" }),
        event({ override }),
        event({ override }),
        event(),
      ])
    ).toMatchObject({ override: `older; ${override}`, result: "failed" });
  }
);

it.prop(
  "restart diagnostics remove control sequences but retain printable evidence",
  [count, integer(30, 39)],
  ([n, color]) => {
    expect(
      redactStderrExcerpt(`\u001B[${color}mfixture ${n}\u001B[0m\u0000`)
    ).toBe(`fixture ${n}`);
  }
);

it.prop(
  "a known candidate error returns allowlisted context but omits unrelated stderr",
  [count],
  ([code]) => {
    const raw = `fixture opaque note ${code}\nCandidate command failed (exit ${code})\nSystemdUnit.reconcile\nEACCES`;
    expect(sanitizeCandidateStderr(raw)).toBe(
      `Candidate command failed; SystemdUnit.reconcile; EACCES; exit ${code}`
    );
  }
);

it.effect.prop(
  "ship drift compares a captured SHA to new evidence and refuses to infer drift from a missing sample",
  [count, Schema.Boolean, Schema.Boolean],
  ([n, beforePresent, afterPresent]) =>
    Effect.gen(function* driftComparison() {
      const samples = [
        beforePresent ? Option.some(`sha-${n}`) : Option.none(),
        afterPresent ? Option.some(`sha-${n + 1}`) : Option.none(),
      ];

      const read = Effect.sync(() => samples.shift() ?? Option.none());
      const recheck = yield* shippedDrift(read);
      expect(yield* recheck).toBe(beforePresent && afterPresent);
      expect(samples).toEqual([]);
    })
);

it.prop(
  "heartbeat wire output allows a known step and tag but not a free-form failure description",
  [count, Schema.Literals(["cycle", "journal.write", "notifications.send"])],
  ([at, step]) => {
    const decode = Schema.decodeUnknownOption(AlarmHeartbeat);

    const row = {
      at,
      consecutiveFailures: 1,
      outcome: `Alarm step ${step} failed (FleetError)`,
    };

    expect(Option.isSome(decode(row))).toBe(true);
    expect(
      Option.isNone(
        decode({ ...row, outcome: `${row.outcome}: fixture ${at}` })
      )
    ).toBe(true);
  }
);
