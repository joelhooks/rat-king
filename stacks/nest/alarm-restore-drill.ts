import { DateTime, Effect, Option, Result, Schema } from "effect";
import type { Layer } from "effect";

import {
  HostShell,
  HostError,
} from "../../packages/alchemy-nest/src/host-shell.ts";
import type { Interface } from "../../packages/alchemy-nest/src/host-shell.ts";
import type { AlarmReadingValue } from "./alarm-config.ts";
import {
  RestoreDrillFailure,
  restoreDrillTailScript,
} from "./restore-drill-receipts.ts";
import { PassingDrillReceipt } from "./restore-drill.ts";

const day = 86_400_000;

const maxPassAge = 8 * day;

const maxArchiveAge = 3 * day;

const clockSkew = 300_000;

const finishedAt = Schema.DateTimeUtcFromString;

const DrillReceipt = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ ...PassingDrillReceipt.fields, finishedAt }),
    Schema.Struct({
      failureReason: Schema.optionalKey(RestoreDrillFailure),
      finishedAt,
      schemaVersion: Schema.Literal(1),
      status: Schema.Literal("fail"),
    }),
  ])
);

export const RestoreDrillFact = Schema.Union([
  Schema.Literals(["missing", "invalid", "unavailable", "failed", "off"]),
  Schema.Struct({ archiveAt: Schema.Finite, completedAt: Schema.Finite }),
  Schema.Struct({ failureReason: RestoreDrillFailure }),
]);

type Fact = typeof RestoreDrillFact.Type;

const archiveTime = (archiveId: string) =>
  DateTime.make(
    archiveId.replace(
      /^(?<year>\d{4})(?<month>\d{2})(?<day>\d{2})T(?<hour>\d{2})(?<minute>\d{2})(?<second>\d{2})(?<fraction>\.\d{3})\d{3}Z-.+$/u,
      "$<year>-$<month>-$<day>T$<hour>:$<minute>:$<second>$<fraction>Z"
    )
  );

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

    const value = receipt.success;

    if (value.status === "fail") {
      return value.failureReason === undefined
        ? "failed"
        : { failureReason: value.failureReason };
    }

    const archive = archiveTime(value.archiveId);

    return Option.isNone(archive)
      ? "invalid"
      : {
          archiveAt: DateTime.toEpochMillis(archive.value),
          completedAt: DateTime.toEpochMillis(value.finishedAt),
        };
  },
  Effect.orElseSucceed((): Fact => "unavailable")
);

export const observeRestoreDrill = <E, R>(
  path: string,
  connection: Layer.Layer<HostShell, E, R>
) =>
  Effect.gen(function* observe() {
    const host = yield* HostShell;

    const result = yield* host.exec([
      "/usr/bin/python3",
      "-I",
      "-c",
      restoreDrillTailScript,
      path,
    ]);

    switch (result.code) {
      case 0: {
        return yield* collectRestoreDrill(path, () =>
          Effect.succeed(new TextEncoder().encode(result.stdout))
        );
      }

      case 44: {
        return "missing";
      }

      case 65: {
        return "invalid";
      }

      default: {
        return yield* new HostError({
          operation: "read",
          reason: "Restore drill receipt tail unavailable",
        });
      }
    }
  }).pipe(
    Effect.provide(connection),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed((): Fact => "unavailable"),
    Effect.catchDefect(() => Effect.succeed<Fact>("unavailable"))
  );

const failureEvidence: Record<typeof RestoreDrillFailure.Type, string> = {
  "backup-lock-busy": "mailbox backup holds the lock",
  "backup-lock-unavailable": "mailbox backup lock is unavailable",
  "config-invalid": "stage configuration could not be loaded or decoded",
  "drill-failed":
    "restore or teardown proof failed; see the drill journal and receipt",
  interrupted: "drill was interrupted",
  "launcher-exec-failed": "systemd could not execute the Node launcher",
  "launcher-failed":
    "launcher exited before writing a receipt; see the drill journal",
  "not-configured": "weekly restore drill is not configured on the host",
  "receipt-mismatch":
    "launcher and host stage configuration disagree on the receipt path",
  timeout: "drill timed out",
  "wrong-stage": "host stage is not fleet",
};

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
      if ("failureReason" in fact) {
        return warn(
          `newest restore drill failed: ${failureEvidence[fact.failureReason]}`
        );
      }

      if (
        fact.completedAt > now + clockSkew ||
        fact.archiveAt > fact.completedAt + clockSkew
      ) {
        return warn("newest restore drill receipt is dated in the future");
      }

      if (now - fact.completedAt > maxPassAge) {
        return warn("no passing restore drill in 8 days");
      }

      return fact.completedAt - fact.archiveAt > maxArchiveAge
        ? warn("restore drill passed against an archive over 3 days old")
        : { status: "ok" };
    }
  }
};
