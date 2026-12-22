import { Schema } from "effect";

import { HostedTarget } from "./alarm-config.ts";
import type {
  AlarmKeyValue,
  AlarmReadingValue,
  AlarmSettingsValue,
} from "./alarm-config.ts";
import type { AlarmJournalValue } from "./alarm.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const HostedStatus = Schema.Struct({
  drainInProgress: Schema.Boolean,
  unsettled: Schema.Struct({
    ageMs: Schema.NullOr(Count),
    episodes: Count,
    kind: Schema.NullOr(Schema.Literals(["admitted", "delivered"])),
    lastFiredAt: Schema.NullOr(Count),
    overdue: Schema.Boolean,
    thresholdMs: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
}).check(
  Schema.makeFilter(
    ({ unsettled: row }) =>
      (row.kind === null) === (row.ageMs === null) &&
      (row.episodes === 0) === (row.lastFiredAt === null) &&
      row.overdue === (row.ageMs !== null && row.ageMs >= row.thresholdMs)
  )
);

export const HostedFact = Schema.Struct({
  name: HostedTarget.fields.name,
  reason: Schema.optionalKey(Schema.String),
  status: Schema.NullOr(HostedStatus),
});

export const HostedCursor = Schema.Struct({
  ...HostedTarget.fields,
  awaitingCount: Schema.optionalKey(Schema.Boolean),
  clears: Schema.optionalKey(Count),
  episodes: Count,
  goodReads: Schema.optionalKey(Count),
  lastSummaryAt: Schema.optionalKey(Count),
  reported: Schema.optionalKey(Count),
  warnings: Schema.optionalKey(Count),
});

export const hostedKey = (name: string): `hosted.unsettled/${string}` =>
  `hosted.unsettled/${name}`;

export const isHostedKey = (key: string) => key.startsWith("hosted.unsettled/");

export const countHostedNotice = (
  journal: AlarmJournalValue,
  key: AlarmKeyValue,
  kind: "fire" | "clear"
): AlarmJournalValue => {
  const cursor = journal.hosted;

  if (!cursor || key !== hostedKey(cursor.name)) {
    return journal;
  }

  const counter = kind === "fire" ? "warnings" : "clears";

  return {
    ...journal,
    hosted: { ...cursor, [counter]: (cursor[counter] ?? 0) + 1 },
  };
};

export const hostedNoticeLog = (
  prior: AlarmJournalValue,
  current: AlarmJournalValue
) => {
  const cursor = current.hosted;

  if (
    !cursor ||
    (cursor.name === prior.hosted?.name &&
      cursor.owner === prior.hosted.owner &&
      cursor.warnings === prior.hosted.warnings &&
      cursor.clears === prior.hosted.clears) ||
    (cursor.warnings === undefined && cursor.clears === undefined)
  ) {
    return null;
  }

  return {
    alarm: "hosted-owner-notices",
    clearsTotal: cursor.clears ?? 0,
    key: hostedKey(cursor.name),
    warningsTotal: cursor.warnings ?? 0,
  };
};

export const hostedReadings = (fact: typeof HostedFact.Type | undefined) => {
  const readings: Partial<Record<AlarmKeyValue, AlarmReadingValue>> = {};

  if (!fact) {
    return readings;
  }

  const key = hostedKey(fact.name);

  if (fact.status === null) {
    readings[key] = {
      evidence: fact.reason ?? "Hosted status unavailable",
      status: "unknown",
    };

    return readings;
  }

  const { drainInProgress, unsettled } = fact.status;

  readings[key] = unsettled.overdue
    ? {
        evidence: `${unsettled.kind} mail age ${unsettled.ageMs} ms, threshold ${unsettled.thresholdMs} ms, drain ${drainInProgress ? "in progress" : "idle"}, episodes ${unsettled.episodes}`,
        severity: "warn",
        status: "firing",
      }
    : { status: "ok" };

  return readings;
};

const retireHosted = (journal: AlarmJournalValue): AlarmJournalValue => {
  const { hosted: _previous, ...rest } = journal;

  return {
    ...rest,
    alarms: Object.fromEntries(
      Object.entries(rest.alarms).filter(([key]) => !isHostedKey(key))
    ),
    notices: rest.notices.filter(({ key }) => !isHostedKey(key)),
    pending: rest.pending.filter(({ key }) => !isHostedKey(key)),
  };
};

export const resetHosted = (
  journal: AlarmJournalValue,
  target: AlarmSettingsValue["hostedTarget"]
) => {
  const prior = journal.hosted;

  return prior && (prior.name !== target?.name || prior.owner !== target?.owner)
    ? retireHosted(journal)
    : journal;
};

const recoverySamples = 5;

const nextCursor = (
  prior: typeof HostedCursor.Type | undefined,
  target: typeof HostedTarget.Type,
  row: (typeof HostedStatus.Type)["unsettled"],
  firing: boolean
): typeof HostedCursor.Type => {
  const { episodes, overdue } = row;
  const reset = !prior || episodes < prior.episodes;
  const before = reset ? episodes : prior.episodes;
  const previous = reset ? episodes : (prior.reported ?? before);
  const newWarning = overdue && !firing;
  const late = prior?.awaitingCount === true && !reset;

  const covered =
    (newWarning || late) && episodes === before + 1 && previous === before;

  return {
    ...prior,
    ...target,
    awaitingCount:
      overdue &&
      episodes === before &&
      (late || (newWarning && (!reset || episodes === 0))),
    episodes,
    goodReads: overdue
      ? 0
      : Math.min(recoverySamples, (prior?.goodReads ?? 0) + 1),
    reported: covered ? episodes : previous,
  };
};

export const deferHostedClear = (
  journal: AlarmJournalValue,
  key: AlarmKeyValue,
  reading: AlarmReadingValue
) =>
  reading.status === "ok" &&
  journal.alarms[key]?.value === "firing" &&
  (journal.hosted?.goodReads ?? 0) < recoverySamples;

export const trackHosted = (
  current: AlarmJournalValue,
  settings: AlarmSettingsValue,
  fact: typeof HostedFact.Type | undefined,
  now: number
): AlarmJournalValue => {
  const target = settings.hostedTarget;
  const prior = current.hosted;

  if (!target || fact?.name !== target.name || !fact.status) {
    return prior ? { ...current, hosted: { ...prior, goodReads: 0 } } : current;
  }

  const key = hostedKey(target.name);
  const row = fact.status.unsettled;

  const hosted = nextCursor(
    prior,
    target,
    row,
    current.alarms[key]?.value === "firing"
  );

  const previous = hosted.reported ?? row.episodes;

  const notices = current.notices.filter(
    (notice) => notice.key !== key || notice.kind !== "history"
  );

  const next = { ...current, hosted, notices };

  if (
    previous >= row.episodes ||
    (hosted.lastSummaryAt !== undefined &&
      now - hosted.lastSummaryAt <
        (settings.renotifyMinutes ?? 120) * 60_000) ||
    current.pending.some((item) => item.key === key && item.history === true)
  ) {
    return next;
  }

  return {
    ...next,
    notices: [
      ...notices,
      {
        incident: now,
        key,
        kind: "history",
        recipients: [target.owner],
        text: `${key}: the overdue counter rose from ${previous} to ${row.episodes} between checks. Mail is ${row.overdue ? "still overdue" : "no longer overdue"}. SR 🐀`,
      },
    ],
  };
};
