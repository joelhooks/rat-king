import { Effect, FileSystem, Schema } from "effect";

export const AlarmStep = Schema.Literals([
  "journal.read",
  "journal.write",
  "facts.collect",
  "maintenance.inbox",
  "maintenance.notices",
  "notifications.prepare",
  "notifications.send",
  "notifications.page",
  "cycle",
]);

const ErrorTag = Schema.Literals([
  "FleetError",
  "PlatformError",
  "SystemError",
  "BadArgument",
  "SchemaError",
  "TimeoutError",
  "UnknownError",
]);

export const TaggedFailure = Schema.Struct({ _tag: ErrorTag });

export const StepOutcome = Schema.TemplateLiteral([
  "Alarm step ",
  AlarmStep,
  " failed (",
  ErrorTag,
  ")",
]);

export const Outcome = Schema.Union([
  StepOutcome,
  Schema.Literals([
    "ok",
    "Alarm measurements unavailable",
    "Alarm cycle timed out",
    "Alarm journal unavailable",
    "Alarm notifications unavailable",
    "Alarm operation unavailable",
  ]),
]);

export const LookupTrouble = Schema.Literals([
  "no answer in time",
  "no connection",
  "refused",
  "unknown",
  "unreadable answer",
]);

export interface LookupGap {
  readonly failed: number;
  readonly kinds: readonly (typeof LookupTrouble.Type)[];
  readonly of: number;
}

const Count = Schema.Int.check(Schema.isGreaterThan(0));

export const FailedLookups = Schema.Struct({
  failed: Count,
  of: Count,
  since: Schema.Finite,
});

export const AlarmHeartbeat = Schema.Struct({
  at: Schema.Finite,
  consecutiveFailures: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  degradedSince: Schema.optionalKey(Schema.Finite),
  failedLookups: Schema.optionalKey(FailedLookups),
  outcome: Outcome,
});

export const readAlarmHeartbeat = Effect.fn("Alarm.readHeartbeat")(
  function* readAlarmHeartbeat(directory: string) {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.readFileString(`${directory}/alarm-heartbeat.json`).pipe(
      Effect.flatMap(
        Schema.decodeEffect(Schema.fromJsonString(AlarmHeartbeat))
      ),
      Effect.orElseSucceed(() => null)
    );
  }
);
