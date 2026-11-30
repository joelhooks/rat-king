import { DateTime, Effect, Result, Schema } from "effect";

import type { Interface } from "../../packages/alchemy-nest/src/host-shell.ts";
import type { AlarmReadingValue } from "./alarm-config.ts";
import { PassingDrillReceipt } from "./restore-drill.ts";

const maxPassAge = 8 * 86_400_000;

const finishedAt = Schema.DateTimeUtcFromString;

const DrillReceipt = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ ...PassingDrillReceipt.fields, finishedAt }),
    Schema.Struct({
      finishedAt,
      schemaVersion: Schema.Literal(1),
      status: Schema.Literal("fail"),
    }),
  ])
);

export const RestoreDrillFact = Schema.Union([
  Schema.Literals(["missing", "invalid", "unavailable", "failed", "off"]),
  Schema.Struct({ completedAt: Schema.Finite }),
]);

type Fact = typeof RestoreDrillFact.Type;

export const collectRestoreDrill = Effect.fn("Alarm.collectRestoreDrill")(
  function* collectRestoreDrill(path: string, read: Interface["read"]) {
    const bytes = yield* read(path);

    const text =
      bytes === undefined ? "" : new TextDecoder().decode(bytes).trimEnd();

    if (text === "") {
      return "missing";
    }

    const latest = text.slice(text.lastIndexOf("\n") + 1);

    const receipt = Schema.decodeResult(DrillReceipt)(latest);

    if (Result.isFailure(receipt)) {
      return "invalid";
    }

    return receipt.success.status === "fail"
      ? "failed"
      : { completedAt: DateTime.toEpochMillis(receipt.success.finishedAt) };
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed((): Fact => "unavailable")
    )
);

const warn = (evidence: string): AlarmReadingValue => ({
  evidence,
  severity: "warn",
  status: "firing",
});

export const restoreDrillReading = (
  fact: Fact | undefined,
  now: number
): AlarmReadingValue => {
  switch (fact) {
    case undefined:
    case "off": {
      return { status: "off" };
    }

    case "missing": {
      return warn("no restore drill receipt");
    }

    case "failed": {
      return warn("newest restore drill failed");
    }

    case "invalid": {
      return warn("newest restore drill receipt is invalid");
    }

    case "unavailable": {
      return warn("restore drill receipts could not be read");
    }

    default: {
      if (fact.completedAt > now) {
        return warn("newest restore drill receipt is dated in the future");
      }

      return now - fact.completedAt > maxPassAge
        ? warn("no passing restore drill in 8 days")
        : { status: "ok" };
    }
  }
};
