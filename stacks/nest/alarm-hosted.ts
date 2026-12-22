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
  status: Schema.NullOr(HostedStatus),
});

export const HostedCursor = Schema.Struct({
  ...HostedTarget.fields,
  episodes: Count,
});

export const hostedKey = (name: string): AlarmKeyValue =>
  `hosted.unsettled/${name}`;

export const isHostedKey = (key: string) => key.startsWith("hosted.unsettled/");

export const hostedReadings = (fact: typeof HostedFact.Type | undefined) => {
  const readings: Partial<Record<AlarmKeyValue, AlarmReadingValue>> = {};

  if (!fact) {
    return readings;
  }

  const key = hostedKey(fact.name);

  if (fact.status === null) {
    readings[key] = {
      evidence: "Hosted status unavailable",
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

export const trackHosted = (
  current: AlarmJournalValue,
  target: AlarmSettingsValue["hostedTarget"],
  fact: typeof HostedFact.Type | undefined,
  now: number
): AlarmJournalValue => {
  if (!target || fact?.name !== target.name || !fact.status) {
    return current;
  }

  const { episodes, overdue } = fact.status.unsettled;
  const previous = current.hosted?.episodes ?? episodes;
  const key = hostedKey(target.name);
  const delta = episodes - previous;

  const missed =
    delta - (overdue && current.alarms[key]?.value !== "firing" ? 1 : 0);

  const next = { ...current, hosted: { ...target, episodes } };

  if (missed <= 0) {
    return next;
  }

  return {
    ...next,
    notices: [
      ...next.notices,
      {
        incident: now,
        key,
        kind: "history",
        recipients: [target.owner],
        text: `${key}: the overdue counter rose from ${previous} to ${episodes} between checks. Mail is ${overdue ? "still overdue" : "no longer overdue"}. SR 🐀`,
      },
    ],
  };
};
