import { Clock, Console, DateTime, Effect, FileSystem, Schema } from "effect";

import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import { clientsLine, readClientVersions } from "./alarm-clients.ts";
import { alarmSourceMetadata } from "./alarm-config.ts";
import { readAlarmJournal } from "./alarm-journal.ts";
import type { SourceState } from "./alarm-sources.ts";
import { collectComms, doneBar } from "./comms.ts";
import type { CountsValue } from "./comms.ts";
import { configDoctor } from "./config-doctor.ts";
import type { FailedHealth } from "./digest-config.ts";
import { FleetDigest } from "./digest-config.ts";
import {
  DigestJson,
  doctorUnavailableSummary,
  healthUnavailableSummary,
} from "./health.ts";
import type { HealthDigest } from "./health.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

export { FleetDigest } from "./digest-config.ts";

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
  local: CountsValue,
  at: string,
  doctor?: {
    readonly reasons: readonly string[];
    readonly status: "ok" | "warn" | "fail";
  },
  quarantineOff = false
) => {
  const { fallbacks, lost, quarantined, sent } = local;

  const reasons = [
    ...health.reasons,
    ...(doctor?.reasons ?? []),
    ...(lost > 0
      ? [`${lost} messages lost (network and fallback both failed) in 24h`]
      : []),
    ...(fallbacks > 0 ? [`${fallbacks} intercom fallbacks in 24h`] : []),
    ...(quarantined > 0
      ? [`${quarantined} quarantined deliveries in 24h`]
      : []),
  ];

  let status: "ok" | "warn" | "fail" = "ok";

  if (health.status === "fail" || doctor?.status === "fail" || lost > 0) {
    status = "fail";
  } else if (
    health.status === "warn" ||
    doctor?.status === "warn" ||
    fallbacks > 0 ||
    quarantined > 0
  ) {
    status = "warn";
  }

  return {
    at,
    comms: {
      fallbacks_24h: fallbacks,
      lost_24h: lost,
      quarantined_24h: quarantineOff ? null : quarantined,
      sent_24h: sent,
    },
    rat_king: health,
    reasons,
    status,
  };
};

export const commsCounts = (
  config: StageConfigValue,
  now: number,
  mode?: "receipts"
) =>
  Effect.all(
    {
      primary: collectComms(config.comms.local, now - 86_400_000, mode),
      secondary:
        config.comms.remote === undefined
          ? Effect.succeed(null)
          : collectComms(config.comms.remote, now - 86_400_000, mode),
    },
    { concurrency: "unbounded" }
  );

export const doneBarCommand = Effect.fn("Nest.doneBar")(
  function* doneBarCommand(config: StageConfigValue) {
    const { primary, secondary } = yield* commsCounts(
      config,
      yield* Clock.currentTimeMillis
    );

    const passed = doneBar(primary, secondary);

    yield* Console.log(
      JSON.stringify({ local: primary, passed, remote: secondary })
    );

    if (!passed) {
      return yield* refuse("Done-bar not met");
    }

    return yield* Effect.void;
  }
);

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
      const previous = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(FleetDigest)
      )(last).pipe(
        Effect.mapError(
          () => new FleetError({ reason: "Invalid digest history" })
        )
      );

      previousDoctorCount = previous.doctorUnavailableCount ?? 0;
      previousHealthCount = previous.healthUnavailableCount ?? 0;

      if ("observedAt" in previous.rat_king) {
        prior = yield* Schema.encodeEffect(DigestJson)(previous.rat_king);
      }
    }
  }

  const now = yield* Clock.currentTimeMillis;
  const metadata = alarmSourceMetadata(config.alarm);
  const quarantineOff = metadata.alarmSources?.quarantine === "off";
  const doctorOff = metadata.alarmSources?.doctor === "off";

  const { primary } = yield* commsCounts(
    config,
    now,
    quarantineOff ? "receipts" : undefined
  );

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
    primary,
    DateTime.formatIso(DateTime.makeUnsafe(now)).replace(/\.\d{3}Z$/u, "Z"),
    doctorOff ? undefined : yield* configDoctor(config),
    quarantineOff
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
