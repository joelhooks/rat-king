import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import { expect } from "vitest";
import { initialTransition, transition } from "xstate";

import { backupLifecycle } from "../../../stacks/nest/backup-lifecycle.ts";
import { drainMachine } from "../../../stacks/nest/drain-machine.ts";
import { preparedBackoff } from "../../../stacks/nest/ship-select.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const count = integer(1, 1000);

const action = Schema.Literals([
  "ACK",
  "DONE",
  "EXEC",
  "FAILURE",
  "PRINTED",
  "SUCCESS",
]);

type DrainAction = typeof action.Type;

const drainCommand = (type: DrainAction) => ({
  check: () => true,
  // oxlint-disable-next-line typescript/promise-function-async -- fast-check owns this Promise boundary.
  run: (
    model: { acknowledge: boolean; done: boolean; ran: boolean; seen: boolean },
    real: { state: ReturnType<typeof drainMachine.getInitialSnapshot> }
  ) => {
    if (!model.done) {
      if (model.acknowledge) {
        model.done = type === "DONE";
      } else if (model.ran) {
        model.acknowledge = type === "SUCCESS";
        model.done = type === "FAILURE";
      } else if (model.seen) {
        model.ran = type === "EXEC";
        model.done = type === "DONE";
      } else {
        model.seen = type === "PRINTED";
        model.acknowledge = type === "ACK";
      }
    }

    [real.state] = transition(drainMachine, real.state, { type });
    expect(real.state.matches("acking")).toBe(!model.done && model.acknowledge);
    expect(real.state.matches("processing")).toBe(
      !model.done && model.ran && !model.acknowledge
    );
    expect(real.state.status === "done").toBe(model.done);

    return Promise.resolve();
  },
  toString: () => type,
});

it.effect.prop(
  "a drain can only acknowledge explicitly or after successful execution and cannot revive after termination",
  [Schema.Array(action).check(Schema.isMinLength(1), Schema.isMaxLength(32))],
  ([actions]) =>
    Effect.promise(
      asyncModelRun.bind(
        undefined,
        () => ({
          model: { acknowledge: false, done: false, ran: false, seen: false },
          real: { state: initialTransition(drainMachine)[0] },
        }),
        actions.map(drainCommand)
      )
    )
);

const backupAction = Schema.Literals([
  "abandoned",
  "copied",
  "failed",
  "published",
  "ready",
  "recovered",
  "refused",
  "retained",
  "started",
  "stopped",
  "verified",
]);

type BackupAction = typeof backupAction.Type;

const protocol = [
  "ready",
  "stopped",
  "copied",
  "started",
  "published",
  "verified",
  "retained",
] as const;

const backupCommand = (type: BackupAction) => ({
  check: () => true,
  // oxlint-disable-next-line typescript/promise-function-async -- fast-check owns this Promise boundary.
  run: (
    model: { failed: boolean; progress: number; recovering: boolean },
    real: { state: ReturnType<typeof backupLifecycle.getInitialSnapshot> }
  ) => {
    if (!model.failed && model.progress < protocol.length) {
      if (model.recovering) {
        model.failed = type === "recovered" || type === "refused";
      } else if (type === protocol[model.progress]) {
        model.progress += 1;
      } else if (
        type === "failed" &&
        model.progress > 0 &&
        model.progress < 4
      ) {
        model.recovering = true;
      } else if (type === "abandoned" && model.progress >= 4) {
        model.failed = true;
      }
    }

    [real.state] = transition(backupLifecycle, real.state, { type });
    expect(real.state.matches("recovering")).toBe(
      model.recovering && !model.failed
    );
    expect(real.state.matches("failed")).toBe(model.failed);
    expect(real.state.can({ type: "retained" })).toBe(
      !model.failed && !model.recovering && model.progress === 6
    );
    expect(real.state.matches("complete")).toBe(
      model.progress === protocol.length
    );

    return Promise.resolve();
  },
  toString: () => type,
});

it.effect.prop(
  "backup milestones must occur in order, and recovery after a failed stop cannot publish",
  [
    Schema.Array(backupAction).check(Schema.isMaxLength(40)),
    integer(0, 7),
    Schema.Boolean,
  ],
  ([noise, prefix, recovery]) => {
    const actions = [
      ...protocol.slice(0, prefix),
      ...(recovery ? (["failed"] as const) : []),
      ...noise,
      ...protocol,
    ];

    return Effect.promise(
      asyncModelRun.bind(
        undefined,
        () => ({
          model: { failed: false, progress: 0, recovering: false },
          real: { state: initialTransition(backupLifecycle)[0] },
        }),
        actions.map(backupCommand)
      )
    );
  }
);

it.prop(
  "candidate cooldown is measured from the last observed failure rather than the first",
  [count, count],
  ([now, elapsed]) => {
    const backoff = preparedBackoff();
    backoff.fail("candidate", now, "first");
    backoff.fail("candidate", now + elapsed, "second");
    expect(backoff.waiting("candidate", now + elapsed + 239)).toBe("second");
    expect(backoff.waiting("candidate", now + elapsed + 240)).toBeUndefined();
  }
);

it.prop(
  "candidate cooldown reaches the 30-minute cap and expires exactly at its boundary",
  [count, integer(5, 12)],
  ([now, failures]) => {
    const backoff = preparedBackoff();
    const sha = `fixture-${now}`;

    for (let index = 0; index < failures; index += 1) {
      backoff.fail(sha, now, `attempt-${index}`);
    }

    expect(backoff.waiting(sha, now + 1799)).toBe(`attempt-${failures - 1}`);
    expect(backoff.waiting(sha, now + 1800)).toBeUndefined();
  }
);

it.prop(
  "clearing one candidate resets its delay without clearing another candidate's history",
  [count, count],
  ([now, n]) => {
    const backoff = preparedBackoff();
    const held = `held-${n}`;
    const ready = `ready-${n}`;
    backoff.fail(held, now, "first");
    backoff.fail(held, now, "second");
    backoff.fail(ready, now, "ready was refused");
    backoff.clear(ready);
    backoff.fail(ready, now, "ready was retried");
    expect(backoff.waiting(ready, now + 120)).toBeUndefined();
    expect(backoff.waiting(held, now + 120)).toBe("second");
  }
);

it.prop(
  "the prepared-candidate history retains 512 keys and evicts the oldest key only on new admission",
  [count],
  ([now]) => {
    const backoff = preparedBackoff();

    for (let i = 0; i < 512; i += 1) {
      backoff.fail(`candidate-${i}`, now, `refusal-${i}`);
    }

    backoff.fail("candidate-511", now, "updated");
    expect(backoff.waiting("candidate-0", now)).toBe("refusal-0");
    backoff.fail("candidate-512", now, "new");
    expect(backoff.waiting("candidate-0", now)).toBeUndefined();
    expect(backoff.waiting("candidate-1", now)).toBe("refusal-1");
    expect(backoff.waiting("candidate-511", now)).toBe("updated");
  }
);
