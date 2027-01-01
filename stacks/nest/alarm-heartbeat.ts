import { Cause, Clock, Effect, Schema } from "effect";

import { writePrivateJson } from "../../packages/ratking-client/src/directory.ts";
import {
  AlarmHeartbeat,
  Outcome,
  StepOutcome,
  TaggedFailure,
  readAlarmHeartbeat,
} from "./alarm-heartbeat-schema.ts";
import type { AlarmStep, LookupGap } from "./alarm-heartbeat-schema.ts";
import type { HealthDigest } from "./health.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

export { writePrivateJson as writeAlarmFile } from "../../packages/ratking-client/src/directory.ts";

export {
  AlarmHeartbeat,
  readAlarmHeartbeat,
} from "./alarm-heartbeat-schema.ts";

export const alarmStep = <A, E, R>(
  step: typeof AlarmStep.Type,
  effect: Effect.Effect<A, E, R>
) =>
  effect.pipe(
    Effect.mapError((failure) => {
      if (
        Schema.is(FleetError)(failure) &&
        Schema.is(StepOutcome)(failure.reason)
      ) {
        return failure;
      }

      const tag = Schema.is(TaggedFailure)(failure)
        ? failure._tag
        : "UnknownError";

      return new FleetError({ reason: `Alarm step ${step} failed (${tag})` });
    })
  );

interface AlarmCycleFailure {
  readonly _tag: string;
}

export const alarmFailure = (
  failure: AlarmCycleFailure
): typeof Outcome.Type => {
  if (Schema.is(FleetError)(failure)) {
    if (Schema.is(Outcome)(failure.reason)) {
      return failure.reason;
    }

    if (failure.reason.toLowerCase().includes("journal")) {
      return "Alarm journal unavailable";
    }
  }

  return Cause.isTimeoutError(failure)
    ? "Alarm cycle timed out"
    : "Alarm operation unavailable";
};

export const nextAlarmHeartbeat = (
  previous: typeof AlarmHeartbeat.Type | null,
  at: number,
  outcome: typeof Outcome.Type
): typeof AlarmHeartbeat.Type => {
  if (outcome === "ok") {
    return { at, consecutiveFailures: 0, outcome };
  }

  return {
    at,
    consecutiveFailures:
      outcome === "Alarm notifications unavailable"
        ? 0
        : (previous?.consecutiveFailures ?? 0) + 1,
    degradedSince: previous?.degradedSince ?? at,
    outcome,
  };
};

const LOOKUP_BREAK_MS = 10 * 60_000;

const lookupsFailedBefore = (
  previous: typeof AlarmHeartbeat.Type | null,
  now: number
) =>
  previous === null || previous.at > now || now - previous.at > LOOKUP_BREAK_MS
    ? undefined
    : previous.failedLookups?.since;

export const withFailedLookups = (
  heartbeat: typeof AlarmHeartbeat.Type,
  previous: typeof AlarmHeartbeat.Type | null,
  gap: LookupGap | null
): typeof AlarmHeartbeat.Type =>
  gap === null
    ? heartbeat
    : {
        ...heartbeat,
        failedLookups: {
          failed: gap.failed,
          of: gap.of,
          since: lookupsFailedBefore(previous, heartbeat.at) ?? heartbeat.at,
        },
      };

export const checkAlarmWorkerHealth = (
  heartbeat: typeof AlarmHeartbeat.Type
) =>
  heartbeat.consecutiveFailures > 0 && heartbeat.consecutiveFailures % 5 === 0
    ? Effect.fail(
        new FleetError({
          reason: `Alarm worker failed ${heartbeat.consecutiveFailures} consecutive cycles; restarting`,
        })
      )
    : Effect.void;

export const writeAlarmHeartbeat = Effect.fn("Alarm.writeHeartbeat")(
  function* writeAlarmHeartbeat(
    directory: string,
    heartbeat: typeof AlarmHeartbeat.Type
  ) {
    const json = yield* Schema.encodeEffect(
      Schema.fromJsonString(AlarmHeartbeat)
    )(heartbeat);

    yield* writePrivateJson(`${directory}/alarm-heartbeat.json`, json);
  }
);

export const alarmHeartbeatFailure = (
  heartbeat: typeof AlarmHeartbeat.Type | null,
  now: number
): string | null => {
  if (heartbeat === null) {
    return "alarm worker: heartbeat missing or unreadable";
  }

  if (heartbeat.at > now) {
    return "alarm worker: heartbeat clock invalid";
  }

  if (now - heartbeat.at > 300_000) {
    return "alarm worker: heartbeat older than 5 minutes";
  }

  if (heartbeat.consecutiveFailures >= 5) {
    return `alarm worker: ${heartbeat.consecutiveFailures} cycles failed in a row (${heartbeat.outcome})`;
  }

  if (
    heartbeat.degradedSince !== undefined &&
    now - heartbeat.degradedSince >= 30 * 60_000
  ) {
    return `alarm worker: no healthy cycle for at least 30 minutes (${heartbeat.outcome})`;
  }

  return null;
};

export const withAlarmHeartbeat = Effect.fn("Alarm.digestHeartbeat")(
  function* withAlarmHeartbeat(config: StageConfigValue, digest: HealthDigest) {
    if (config.alarm?.enabled !== true) {
      return digest;
    }

    const reason = alarmHeartbeatFailure(
      yield* readAlarmHeartbeat(config.runtime.RAT_KING_STATE_DIR),
      yield* Clock.currentTimeMillis
    );

    return reason === null
      ? digest
      : {
          ...digest,
          reasons: [...digest.reasons, reason],
          status: "fail" as const,
        };
  }
);
