import { Schema } from "effect";
import { setup, transition } from "xstate";

import { AlarmContext } from "./alarm-config.ts";
import type { AlarmReadingValue, AlarmStateValue } from "./alarm-config.ts";

const Empty = Schema.toStandardSchemaV1(Schema.Struct({ now: Schema.Finite }));

export const alarmMachine = setup({
  schemas: {
    context: Schema.toStandardSchemaV1(AlarmContext),
    events: {
      firing: Schema.toStandardSchemaV1(
        Schema.Struct({
          now: Schema.Finite,
          renotifyMs: Schema.Finite,
          severity: Schema.Literals(["warn", "critical"]),
        })
      ),
      ok: Empty,
    },
  },
}).createMachine({
  context: { lastSent: -1, severity: "warn", since: 0 },
  id: "alarm",
  initial: "ok",
  states: {
    firing: {
      on: {
        firing: ({ context, event }) => ({
          context: {
            ...context,
            lastSent:
              (event.severity === "critical" && context.severity === "warn") ||
              event.now - context.lastSent >= event.renotifyMs
                ? event.now
                : context.lastSent,
            severity: event.severity,
          },
          target: "firing",
        }),
        ok: { target: "recovered" },
      },
    },
    ok: {
      on: {
        firing: ({ event }) => ({
          context: {
            lastSent: event.now,
            severity: event.severity,
            since: event.now,
          },
          target: "firing",
        }),
      },
    },
    recovered: {
      on: {
        firing: ({ event }) => ({
          context: {
            lastSent: event.now,
            severity: event.severity,
            since: event.now,
          },
          target: "firing",
        }),
        ok: { target: "ok" },
      },
    },
  },
});

export const emptyAlarm: AlarmStateValue = {
  context: { lastSent: -1, severity: "warn", since: 0 },
  value: "ok",
};

export const advanceAlarm = (
  prior: AlarmStateValue,
  reading: AlarmReadingValue,
  now: number,
  renotifyMs: number
) => {
  if (reading.status !== "ok" && reading.status !== "firing") {
    return { notice: "none" as const, state: prior };
  }

  const attempt = reading.status === "firing" ? reading.attempt : undefined;

  if (
    attempt !== undefined &&
    prior.value === "firing" &&
    prior.attempt === attempt
  ) {
    return { notice: "none" as const, state: prior };
  }

  const snapshot = alarmMachine.resolveState(
    attempt === undefined ? prior : emptyAlarm
  );

  const [next] = transition(
    alarmMachine,
    snapshot,
    reading.status === "ok"
      ? { now, type: "ok" }
      : { now, renotifyMs, severity: reading.severity, type: "firing" }
  );

  const nextState = { context: next.context, value: next.value };

  const state: AlarmStateValue =
    attempt === undefined ? nextState : { ...nextState, attempt };

  if (prior.value === "firing" && state.value === "recovered") {
    return { notice: "clear" as const, state };
  }

  return {
    notice:
      state.value === "firing" &&
      (attempt !== undefined ||
        prior.value !== "firing" ||
        state.context.lastSent !== prior.context.lastSent ||
        (prior.context.severity === "warn" &&
          state.context.severity === "critical"))
        ? ("fire" as const)
        : ("none" as const),
    state,
  };
};
