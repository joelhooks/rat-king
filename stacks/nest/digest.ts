import { Clock, DateTime, Effect, FileSystem, Option, Schema } from "effect";

import { clientsLine, readClientVersions } from "./alarm-clients.ts";
import { alarmSourceMetadata } from "./alarm-config.ts";
import { readAlarmJournal } from "./alarm-journal.ts";
import type { SourceState } from "./alarm-sources.ts";
import { configDoctor } from "./config-doctor.ts";
import type { FailedHealth } from "./digest-config.ts";
import { FleetDigest, decodeDigestHistoryLine } from "./digest-config.ts";
import {
  DigestJson,
  doctorUnavailableSummary,
  healthUnavailableSummary,
} from "./health.ts";
import type { HealthDigest } from "./health.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

export { FleetDigest, decodeDigestHistoryLine } from "./digest-config.ts";

export const digestMaintenanceReasons = (
  sources: typeof SourceState.Type,
  now: number
): readonly string[] => {
  const cover = sources.measurementMaintenance;

  return cover !== undefined &&
    cover !== null &&
    cover.at <= now &&
    now <= cover.until
    ? [cover.evidence]
    : [];
};

export const composeDigest = (
  health: HealthDigest | typeof FailedHealth.Type,
  at: string,
  doctor?: {
    readonly reasons: readonly string[];
    readonly status: "ok" | "warn" | "fail";
  }
) => {
  const reasons = [...health.reasons, ...(doctor?.reasons ?? [])];

  let status: "ok" | "warn" | "fail" = "ok";

  if (health.status === "fail" || doctor?.status === "fail") {
    status = "fail";
  } else if (health.status === "warn" || doctor?.status === "warn") {
    status = "warn";
  }

  const backupRunOnly =
    "backupRunOnly" in health &&
    health.backupRunOnly &&
    doctor?.status !== "fail";

  const line = { at, rat_king: health, reasons, status };

  return backupRunOnly ? { ...line, backupRunOnly: true } : line;
};

const LOOK_BACK_LINES = 50;

const newestHealth = Effect.fn("Nest.newestHealth")(function* newestHealth(
  lines: readonly string[]
) {
  let newest: string | undefined;

  for (const line of lines.slice(-LOOK_BACK_LINES).toReversed()) {
    const read = yield* decodeDigestHistoryLine(line).pipe(Effect.option);

    if (Option.isSome(read) && "observedAt" in read.value.rat_king) {
      newest = yield* Schema.encodeEffect(DigestJson)(read.value.rat_king);

      break;
    }
  }

  return newest;
});

export const digest = Effect.fn("Nest.digest")(function* digest<E, R = never>(
  config: StageConfigValue,
  health: (prior: string | undefined) => Effect.Effect<HealthDigest, E>,
  waitingMail: Effect.Effect<readonly string[], never, R> = Effect.succeed([])
) {
  const fs = yield* FileSystem.FileSystem;
  const history = `${config.runtime.RAT_KING_STATE_DIR}/health.jsonl`;
  let prior: string | undefined;
  let previousDoctorCount = 0;
  let previousHealthCount = 0;

  if (yield* fs.exists(history)) {
    const lines = (yield* fs.readFileString(history)).trim().split("\n");
    const last = lines.at(-1);

    if (last !== undefined && last !== "") {
      const previous = yield* decodeDigestHistoryLine(last).pipe(
        Effect.mapError(
          () => new FleetError({ reason: "Invalid digest history" })
        )
      );

      previousDoctorCount = previous.doctorUnavailableCount ?? 0;
      previousHealthCount = previous.healthUnavailableCount ?? 0;

      prior = yield* newestHealth(lines);
    }
  }

  const now = yield* Clock.currentTimeMillis;
  const metadata = alarmSourceMetadata(config.alarm);
  const doctorOff = metadata.alarmSources?.doctor === "off";

  const facts = yield* health(prior).pipe(
    Effect.catch(() =>
      Effect.succeed({
        reasons: ["health action produced no digest"],
        status: "fail",
      } satisfies typeof FailedHealth.Type)
    )
  );

  const composed = composeDigest(
    facts,
    DateTime.formatIso(DateTime.makeUnsafe(now)).replace(/\.\d{3}Z$/u, "Z"),
    doctorOff ? undefined : yield* configDoctor(config)
  );

  const mail = yield* waitingMail;

  const clients = clientsLine(
    yield* readClientVersions(config.alarm?.clientVersions),
    now
  );

  const journal = yield* readAlarmJournal(config.runtime.RAT_KING_STATE_DIR);
  const doctorCount = journal.sources.doctorUnavailableCount ?? 0;

  const doctorSummary = doctorUnavailableSummary(
    doctorCount,
    previousDoctorCount,
    journal.sources.doctorUnavailableReason
  );

  const healthCount = journal.sources.healthUnavailableCount ?? 0;

  const line = {
    ...composed,
    ...metadata,
    doctorUnavailableCount: doctorCount,
    healthUnavailableCount: healthCount,
    reasons: [
      ...composed.reasons,
      ...(doctorOff ? [] : doctorSummary),
      ...healthUnavailableSummary(healthCount, previousHealthCount),
      ...digestMaintenanceReasons(journal.sources, now),
      ...mail,
      ...(clients === undefined ? [] : [clients]),
    ],
    waitingMail: mail,
  };

  const encoded = yield* Schema.encodeEffect(
    Schema.fromJsonString(FleetDigest)
  )(line);

  yield* fs.writeFileString(history, `${encoded}\n`, {
    flag: "a",
    mode: 0o600,
  });

  return encoded;
});
