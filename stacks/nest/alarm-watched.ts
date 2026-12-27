import { Schema } from "effect";

import { AlarmKey } from "./alarm-config.ts";
import type {
  AlarmKeyValue,
  AlarmReadingValue,
  AlarmSettingsValue,
} from "./alarm-config.ts";
import { darkReaderHosts, describeDarkHosts } from "./alarm-reader-hosts.ts";
import type { ReaderHostsValue } from "./alarm-reader-hosts.ts";

export const DARK_LIMIT_MS = 86_400_000;

export const DARK_CLEAR_MS = 43_200_000;

export const DARK_STEP_MS = 600_000;

export const UNWATCHED_RENOTIFY_MS = 86_400_000;

type OptionalSource = keyof NonNullable<AlarmSettingsValue["off"]>;

interface Watched {
  readonly alarms: readonly string[];
  readonly ownReadings?: true;
  readonly proof?: string;
}

const optionalSources: Record<OptionalSource, Watched> = {
  cacheHealth: { alarms: ["cache.rewrites"] },
  clientVersions: { alarms: ["client.drift"] },
  frontDeskRelay: { alarms: ["relay.front-desk"] },
  hostedTarget: { alarms: ["hosted.unsettled/"] },
  instances: { alarms: ["instance.down"] },
  mailboxFeed: { alarms: ["letters.skipped", "store.rewound"] },
  readerHeartbeats: {
    alarms: ["readers.crowd", "readers.stuck", "mail.owner/", "mail.stranded/"],
    proof: "readers.crowd",
  },
  recallCanary: { alarms: ["recall.flowing-canary"] },
  restarts: { alarms: ["celld.restarted"] },
  restoreDrillReceipt: { alarms: ["backup.restore-drill"] },
  sessionsBackup: { alarms: ["backup.sessions-index"] },
  wakeOnMail: { alarms: ["mail.wake/"], ownReadings: true },
  wakeTargets: { alarms: ["reader.absent/"] },
};

const requiredSources = {
  backup: { alarms: ["backup.run"] },
  doctor: { alarms: ["issuer.broken", "doctor.unavailable"] },
  mailbox: { alarms: ["celld.down"] },
  receipts: { alarms: ["ship.churn", "ship.failed"] },
  storage: { alarms: ["filer.slots"] },
} satisfies Record<string, Watched>;

const watchedSources = Object.entries({
  ...optionalSources,
  ...requiredSources,
});

export const watchedAlarms = watchedSources.flatMap(([, { alarms }]) => alarms);

const NAMED_KEYS = 5;

const DIRECTORY = "directory";

export const SourceStatuses = Schema.Record(
  Schema.String,
  Schema.Literals(["set", "off", "missing"])
);

export const WatchHistory = Schema.Struct({
  at: Schema.Finite,
  dark: Schema.Record(Schema.String, Schema.Finite),
  named: Schema.Array(Schema.String),
  told: Schema.Array(Schema.String),
});

export const CutCheck = Schema.Struct({
  answered: Schema.Finite,
  total: Schema.Finite,
});

type Statuses = typeof SourceStatuses.Type;

type History = typeof WatchHistory.Type;

type AlarmReadings = Partial<Record<AlarmKeyValue, AlarmReadingValue>>;

interface WatchFacts {
  readonly readerHosts?: ReaderHostsValue;
  readonly sources?: Statuses;
  readonly wakesCut?: typeof CutCheck.Type;
}

type Observed = readonly (readonly [string, AlarmReadingValue])[];

interface WatchResult {
  readonly history?: History;
  readonly readings: AlarmReadings;
  readonly untold: readonly string[];
}

const isAlarmKey = Schema.is(AlarmKey);

const isSet = (settings: AlarmSettingsValue, source: OptionalSource) => {
  if (source === "restarts") {
    return settings.off?.restarts === undefined;
  }

  const value = settings[source];

  return Array.isArray(value) ? value.length > 0 : value !== undefined;
};

const optionalStatus = (
  settings: AlarmSettingsValue,
  source: OptionalSource
) => {
  if (isSet(settings, source)) {
    return "set";
  }

  return settings.off?.[source] === undefined ? "missing" : "off";
};

export const sourceStatuses = (settings: AlarmSettingsValue): Statuses => ({
  backup: "set",
  cacheHealth: optionalStatus(settings, "cacheHealth"),
  clientVersions: optionalStatus(settings, "clientVersions"),
  doctor: settings.sources?.doctor === false ? "off" : "set",
  frontDeskRelay: optionalStatus(settings, "frontDeskRelay"),
  hostedTarget: optionalStatus(settings, "hostedTarget"),
  instances: optionalStatus(settings, "instances"),
  mailbox: "set",
  mailboxFeed: optionalStatus(settings, "mailboxFeed"),
  readerHeartbeats: optionalStatus(settings, "readerHeartbeats"),
  recallCanary: optionalStatus(settings, "recallCanary"),
  receipts: settings.sources?.receipts === false ? "off" : "set",
  restarts: optionalStatus(settings, "restarts"),
  restoreDrillReceipt: optionalStatus(settings, "restoreDrillReceipt"),
  sessionsBackup: optionalStatus(settings, "sessionsBackup"),
  storage: "set",
  wakeOnMail: optionalStatus(settings, "wakeOnMail"),
  wakeTargets: optionalStatus(settings, "wakeTargets"),
});

const covers = (alarm: string, key: string) =>
  alarm.endsWith("/") ? key.startsWith(alarm) : key === alarm;

const coveredBy = ({ alarms }: Watched, key: string) =>
  alarms.some((alarm) => covers(alarm, key));

export const switchedOff = (statuses: Statuses | undefined, key: string) =>
  watchedSources.some(
    ([name, source]) =>
      statuses?.[name] === "off" &&
      !("ownReadings" in source) &&
      coveredBy(source, key)
  );

const proofOf = ({ alarms, proof }: Watched, readings: Observed) =>
  readings.filter(([key]) =>
    proof === undefined ? coveredBy({ alarms }, key) : key === proof
  );

const isUnknown = ([, reading]: Observed[number]) =>
  reading.status === "unknown";

const unreadable = (source: Watched, readings: Observed) => {
  const seen = proofOf(source, readings);

  return seen.length === 0 || seen.some(isUnknown);
};

const mailboxesOf = (readings: Observed, wakesCut: WatchFacts["wakesCut"]) => {
  const seen = readings.filter(([key]) => key.startsWith("mail.owner/"));
  const total = Math.max(seen.length, wakesCut?.total ?? 0);
  const read = seen.filter((item) => !isUnknown(item)).length;

  return { total, unread: total - read };
};

const track = (
  prior: History | undefined,
  watched: ReadonlySet<string>,
  dark: ReadonlySet<string>,
  now: number
) => {
  const step =
    prior === undefined
      ? 0
      : Math.min(Math.max(now - prior.at, 0), DARK_STEP_MS);

  const spent = Object.fromEntries(
    [...new Set([...Object.keys(prior?.dark ?? {}), ...dark])]
      .filter((source) => watched.has(source))
      .flatMap((source) => {
        const before = prior?.dark[source] ?? 0;

        const after = dark.has(source)
          ? Math.min(before + step, DARK_LIMIT_MS)
          : before - step / 2;

        return after < 0 || (after === 0 && !dark.has(source))
          ? []
          : [[source, after] as const];
      })
  );

  return {
    at: now,
    dark: spent,
    named: Object.entries(spent)
      .filter(
        ([source, ms]) =>
          ms >= DARK_LIMIT_MS ||
          (ms > DARK_CLEAR_MS && prior?.named.includes(source) === true)
      )
      .map(([source]) => source),
  };
};

const patternOf = (alarm: string) =>
  alarm.endsWith("/") ? `${alarm}*` : alarm;

const describe = (names: readonly string[], readings: Observed = []) =>
  watchedSources
    .filter(([name]) => names.includes(name))
    .map(([name, source]) => {
      const silent = proofOf(source, readings)
        .filter(isUnknown)
        .map(([key]) => key);

      const more = silent.length - NAMED_KEYS;

      const keys =
        silent.length === 0 || "proof" in source
          ? source.alarms.map(patternOf)
          : [
              ...silent.slice(0, NAMED_KEYS),
              ...(more > 0 ? [`and ${more} more`] : []),
            ];

      return `${name} (${keys.join(", ")})`;
    });

const report = (
  missing: readonly string[],
  named: readonly string[],
  readings: Observed,
  mailboxes: ReturnType<typeof mailboxesOf>,
  hosts: ReturnType<typeof darkReaderHosts>
): AlarmReadingValue => {
  if (missing.length === 0 && named.length === 0 && hosts.length === 0) {
    return { status: "ok" };
  }

  const silent = [
    ...describe(named, readings),
    ...(named.includes(DIRECTORY)
      ? [
          `${DIRECTORY} (${mailboxes.unread} of ${mailboxes.total} mailboxes unreadable)`,
        ]
      : []),
  ];

  return {
    evidence: [
      ...(missing.length === 0
        ? []
        : [
            `Not set up: ${describe(missing).join(", ")}. Set each one up, or give the reason in alarm.off`,
          ]),
      ...(silent.length === 0
        ? []
        : [`No reading for most of the last day: ${silent.join(", ")}`]),
      ...describeDarkHosts(hosts),
    ].join(". "),
    severity: "warn",
    status: "firing",
  };
};

export const watchSources = (
  { readerHosts, sources: statuses, wakesCut }: WatchFacts,
  readings: AlarmReadings,
  prior: History | undefined,
  now: number
): WatchResult => {
  if (statuses === undefined) {
    return {
      ...(prior === undefined ? undefined : { history: prior }),
      readings: { ...readings, "alarm.unwatched": { status: "unknown" } },
      untold: [],
    };
  }

  const observed = Object.entries(readings).flatMap(([key, reading]) =>
    reading === undefined ? [] : [[key, reading] as const]
  );

  const unset = watchedSources.flatMap(([name, source]) => {
    const status = statuses[name] ?? "missing";

    return status === "set" ? [] : [{ name, source, status }];
  });

  const settled: AlarmReadings = { ...readings };

  for (const key of Object.keys(readings).filter(isAlarmKey)) {
    const found = unset.find(
      ({ source }) => !("ownReadings" in source) && coveredBy(source, key)
    );

    if (found !== undefined) {
      settled[key] = { status: found.status === "off" ? "off" : "unknown" };
    }
  }

  const set = watchedSources.filter(([name]) => statuses[name] === "set");
  const mailboxes = mailboxesOf(observed, wakesCut);

  const tracked = track(
    prior,
    new Set([DIRECTORY, ...set.map(([name]) => name)]),
    new Set([
      ...set
        .filter(([, source]) => unreadable(source, observed))
        .map(([name]) => name),
      ...(mailboxes.unread * 2 > mailboxes.total ? [DIRECTORY] : []),
    ]),
    now
  );

  const missing = unset
    .filter(({ status }) => status === "missing")
    .map(({ name }) => name);

  const hosts = darkReaderHosts(
    statuses.readerHeartbeats === "set" ? readerHosts : undefined,
    now
  );

  const listed = [
    ...missing,
    ...tracked.named,
    ...hosts.map(({ host }) => `readers@${host}`),
  ];

  const told = (prior?.told ?? []).filter((name) => listed.includes(name));

  return {
    history: { ...tracked, told },
    readings: {
      ...settled,
      "alarm.unwatched": report(
        missing,
        tracked.named,
        observed,
        mailboxes,
        hosts
      ),
    },
    untold: listed.filter((name) => !told.includes(name)),
  };
};
