import { Clock, Console, DateTime, Effect, Option, Schema } from "effect";

import * as Defs from "../../packages/lexicon/src/defs.ts";
import { CACHE_REPEAT_MS } from "./alarm-cache.ts";
import { AlarmKey, AlarmState, alarmKeys } from "./alarm-config.ts";
import type {
  AlarmKeyValue,
  AlarmReadingValue,
  AlarmSettingsValue,
  AlarmStateValue,
  Severity,
} from "./alarm-config.ts";
import {
  DeskWakeState,
  applySleepDrops,
  clearDesks,
  collectDeskWake,
  emptyDeskWake,
  readNames,
} from "./alarm-desk-wake.ts";
import type {
  DeskWakePorts,
  DeskWakeSighting,
  DeskWakeStateValue,
} from "./alarm-desk-wake.ts";
import { rememberToldLetters } from "./alarm-held-mail.ts";
import {
  HostedCursor,
  countHostedNotice,
  hostedKey,
  hostedNoticeLog,
  deferHostedClear,
  isHostedKey,
  resetHosted,
  trackHosted,
} from "./alarm-hosted.ts";
import { trafficEvidence } from "./alarm-letter-readings.ts";
import { advanceAlarm, emptyAlarm } from "./alarm-machine.ts";
import { PushAttempts } from "./alarm-push-state.ts";
import type { ReaderHostsValue } from "./alarm-reader-hosts.ts";
import type { AlarmRefused } from "./alarm-refusal.ts";
import {
  SourceState,
  emptySources,
  exposedDownInstances,
  observeAlarms,
} from "./alarm-sources.ts";
import type { AlarmFacts } from "./alarm-sources.ts";
import {
  quietMailNames,
  recentlyExisted,
  mailObservationExpired,
  READER_EXISTENCE_MS,
  unseenButDrained,
} from "./alarm-stranded.ts";
import {
  switchedOff,
  UNWATCHED_RENOTIFY_MS,
  watchSources,
} from "./alarm-watched.ts";
import type { FleetError } from "./stage-config.ts";

export const Delivery = Schema.Struct({
  envelope: Defs.EncryptedEnvelope,
  history: Schema.optionalKey(Schema.Boolean),
  key: AlarmKey,
  recipient: Schema.String,
  text: Schema.optionalKey(Schema.String),
});

const Notice = Schema.Struct({
  incident: Schema.Finite,
  key: AlarmKey,
  kind: Schema.Literals(["fire", "clear", "maintenance", "history"]),
  recipients: Schema.Array(Schema.String),
  text: Schema.String,
});

const MaintenanceNoticed = Schema.Struct({
  at: Schema.Finite,
  id: Schema.String,
  key: AlarmKey,
});

export const AlarmJournal = Schema.Struct({
  alarms: Schema.Record(Schema.String, AlarmState),
  hosted: Schema.optionalKey(HostedCursor),
  instanceRecipients: Schema.optionalKey(Schema.Array(Schema.String)),
  mailCleared: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  mailRecipients: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(Schema.String))
  ),
  maintenance: Schema.optionalKey(Schema.Array(MaintenanceNoticed)),
  notices: Schema.Array(Notice),
  pages: Schema.Array(
    Schema.Struct({
      at: Schema.Finite,
      incident: Schema.optionalKey(Schema.Finite),
      key: AlarmKey,
      kind: Schema.optionalKey(Schema.Literal("clear")),
    })
  ),
  pending: Schema.Array(Delivery),
  pushAttempts: Schema.optionalKey(PushAttempts),
  sources: SourceState,
  trafficNotices: Schema.optionalKey(Schema.Array(Schema.String)),
  version: Schema.Literal(1),
  wakeOnMail: Schema.optionalKey(DeskWakeState),
  wakeRecipients: Schema.optionalKey(Schema.Array(Schema.String)),
});

export type AlarmJournalValue = typeof AlarmJournal.Type;

export const emptyJournal: AlarmJournalValue = {
  alarms: {},
  notices: [],
  pages: [],
  pending: [],
  sources: emptySources,
  version: 1,
};

export interface AlarmPorts<R> {
  readonly deskWake?: DeskWakePorts<R>;
  readonly traffic?: {
    readonly load: Effect.Effect<AlarmJournalValue, FleetError, R>;
    readonly save: (
      state: AlarmJournalValue
    ) => Effect.Effect<void, FleetError, R>;
  };
  readonly save: (
    state: AlarmJournalValue
  ) => Effect.Effect<void, FleetError, R>;
  readonly prepare: (
    key: AlarmKeyValue,
    recipients: readonly string[],
    text: string,
    over: boolean
  ) => Effect.Effect<readonly (typeof Delivery.Type)[], FleetError, R>;
  readonly send: (
    delivery: typeof Delivery.Type
  ) => Effect.Effect<void, FleetError | AlarmRefused, R>;
  readonly page?: (text: string) => Effect.Effect<void, FleetError, R>;
  readonly unavailable: Effect.Effect<void, never, R>;
}

const summaries: Partial<Record<AlarmKeyValue, string>> = {
  "alarm.unwatched": "Some alarms have nothing to read",
  "backup.restore-drill": "Mailbox restore drill needs attention",
  "backup.run": "Mailbox backup failed",
  "backup.sessions-index": "Session index backup failed or is stale",
  "cache.rewrites": "Claude sessions are rebuilding their prompt cache",
  "celld.down": "Mailbox health is unavailable",
  "celld.restarted": "Unexplained process restart",
  "client.drift": "Rat King clients are behind the shipped commit",
  "digest.fail": "Fleet digest failed",
  "doctor.unavailable":
    "Configuration doctor unavailable; identity not checked",
  "filer.slots": "Storage free slots are low",
  "instance.down": "Named celld instance health is unavailable",
  "issuer.broken": "Identity configuration is broken",
  "letters.skipped": "Letters were passed over",
  "readers.crowd": "Many readers are stuck at once",
  "readers.stuck": "Desk readers are stuck",
  "recall.flowing-canary": "Flowing recall canary failed",
  "relay.front-desk": "Front-desk relay passes are failing",
  "ship.churn": "Ship restarts exceed the 24 hour churn limit",
  "ship.failed": "Candidate deployment failed",
  "store.rewound": "The mail store lost its newest events",
  "wake.unacked": "Agents are not acknowledging delivered wake mail",
};

const trafficRecipients = ({ owners }: AlarmSettingsValue) => {
  const name = owners["readers.traffic-gap"] ?? owners.readers;

  return name === undefined ? [] : [name];
};

export const alarmRecipients = (
  settings: AlarmSettingsValue,
  key: AlarmKeyValue,
  severity: typeof Severity.Type,
  downInstances: readonly string[] = []
) => {
  if (key === "readers.traffic-gap") {
    return trafficRecipients(settings);
  }

  if (isHostedKey(key)) {
    const target = settings.hostedTarget;

    return target && key === hostedKey(target.name) ? [target.owner] : [];
  }

  if (
    key === "wake.unacked" ||
    key.startsWith("mail.owner/") ||
    key.startsWith("reader.absent/")
  ) {
    return [];
  }

  if (key === "instance.down") {
    return [
      ...new Set([
        settings.broadcast,
        ...(settings.instances ?? [])
          .filter((instance) => downInstances.includes(instance.name))
          .map((instance) => instance.owner),
      ]),
    ];
  }

  const [prefix] = Object.keys(settings.owners)
    .filter(
      (candidate) =>
        key === candidate ||
        key.startsWith(`${candidate}.`) ||
        (candidate === "mail.wake" && key.startsWith("mail.wake/"))
    )
    .toSorted((a, b) => b.length - a.length);

  const owner = prefix === undefined ? undefined : settings.owners[prefix];

  const recipients =
    severity === "critical" || owner === undefined ? [settings.broadcast] : [];

  if (
    key.startsWith("readers.") ||
    key.startsWith("issuer.") ||
    key.startsWith("wake.") ||
    key.startsWith("mail.stranded/") ||
    key.startsWith("mail.wake/")
  ) {
    recipients.push(settings.musterDesk);
  }

  if (owner !== undefined) {
    recipients.push(owner);
  }

  return [...new Set(recipients)];
};

export const recipientNames = ({
  broadcast,
  hostedTarget,
  instances = [],
  musterDesk,
  owners,
  wakeTargets = [],
}: AlarmSettingsValue): readonly string[] =>
  [
    ...new Set([
      broadcast,
      musterDesk,
      ...Object.values(owners),
      ...[...instances, ...wakeTargets].map(({ owner }) => owner),
      ...(hostedTarget === undefined ? [] : [hostedTarget.owner]),
    ]),
  ].toSorted();

export const mayPage = (
  pages: AlarmJournalValue["pages"],
  key: AlarmKeyValue,
  now: number
) =>
  pages.filter((page) => page.kind !== "clear" && now - page.at < 86_400_000)
    .length < 6 &&
  !pages.some(
    (page) =>
      page.kind !== "clear" && page.key === key && now - page.at < 21_600_000
  );

export const PAGE_CONFIRM_MS = 5 * 60_000;

export const PAGE_ACK_WAIT_MS = 10 * 60_000;

const paged = (
  pages: AlarmJournalValue["pages"],
  key: AlarmKeyValue,
  incident: number
) =>
  pages.some(
    (page) =>
      page.kind !== "clear" && page.key === key && page.incident === incident
  );

export const pageDue = (
  pages: AlarmJournalValue["pages"],
  key: AlarmKeyValue,
  before: AlarmStateValue,
  state: AlarmStateValue,
  reading: AlarmReadingValue,
  now: number
) => {
  const incident = state.context.since;

  return (
    !isHostedKey(key) &&
    key !== "wake.unacked" &&
    !key.startsWith("mail.owner/") &&
    !key.startsWith("mail.stranded/") &&
    reading.status === "firing" &&
    reading.severity === "critical" &&
    state.value === "firing" &&
    ((before.value === "firing" && before.context.since === incident) ||
      now - incident >= PAGE_CONFIRM_MS) &&
    now - incident >= PAGE_ACK_WAIT_MS &&
    !paged(pages, key, incident) &&
    mayPage(pages, key, now)
  );
};

export const clearPageText = (
  key: AlarmKeyValue,
  incident: number,
  now: number
) =>
  `✅ cleared ${key} ${incident} after ${Math.max(0, Math.floor((now - incident) / 1000))} seconds. SR 🐀`;

export const alarmText = (
  key: AlarmKeyValue,
  state: AlarmStateValue,
  now: number,
  evidence: string,
  clear: boolean
) =>
  clear
    ? `✅ ${key} cleared after ${Math.max(0, Math.floor((now - state.context.since) / 1000))} seconds. SR 🐀`
    : `🚨 ${key} ${state.context.severity}: ${isHostedKey(key) ? "Hosted mail is overdue" : (summaries[key] ?? "Mail needs its reader")}. Evidence: ${evidence}. Since ${DateTime.formatIso(DateTime.makeUnsafe(state.context.since))}. Incident ${state.context.since}. SR 🐀`;

export const maintenanceText = (key: AlarmKeyValue, evidence: string) =>
  `🛠️ ${key} quiet: ${evidence}. Not paged or broadcast; it alarms as usual if still down after the end plus grace. SR 🐀`;

const noticeMaintenance = (
  journal: AlarmJournalValue,
  key: AlarmKeyValue,
  reading: Extract<AlarmReadingValue, { status: "maintenance" }>,
  now: number
): AlarmJournalValue => {
  const noticed = journal.maintenance ?? [];

  const fresh = reading.windows.filter(
    (id) => !noticed.some((item) => item.key === key && item.id === id)
  );

  if (fresh.length === 0 || reading.recipients.length === 0) {
    return journal;
  }

  return {
    ...journal,
    maintenance: [...noticed, ...fresh.map((id) => ({ at: now, id, key }))],
    notices: [
      ...journal.notices,
      {
        incident: now,
        key,
        kind: "maintenance",
        recipients: reading.recipients,
        text: maintenanceText(key, reading.evidence),
      },
    ],
  };
};

const withAlarmState = (
  journal: AlarmJournalValue,
  key: AlarmKeyValue,
  state: AlarmStateValue
): AlarmJournalValue =>
  state.value === "ok"
    ? journal
    : { ...journal, alarms: { ...journal.alarms, [key]: state } };

const instanceRecoveryRecipients = (
  journal: AlarmJournalValue,
  key: AlarmKeyValue,
  kind: "fire" | "clear"
) =>
  key === "instance.down" && kind === "clear"
    ? (journal.instanceRecipients ?? [])
    : [];

const rememberInstanceRecipients = (
  journal: AlarmJournalValue,
  notice: typeof Notice.Type
): AlarmJournalValue => {
  if (notice.key !== "instance.down") {
    return journal;
  }

  return {
    ...journal,
    instanceRecipients:
      notice.kind === "fire"
        ? [
            ...new Set([
              ...(journal.instanceRecipients ?? []),
              ...notice.recipients,
            ]),
          ]
        : [],
  };
};

const retiredKeys = new Set<string>(["wake.unacked", "quarantine.growth"]);

const live = ({ key }: { readonly key: string }) => !retiredKeys.has(key);

const retireAlarms = (journal: AlarmJournalValue): AlarmJournalValue => ({
  ...journal,
  alarms: Object.fromEntries(
    Object.entries(journal.alarms).filter(
      ([key, state]) => !retiredKeys.has(key) && state.value === "firing"
    )
  ),
  notices: journal.notices.filter(live),
  pages: journal.pages.filter(live),
  pending: journal.pending.filter(live),
  wakeRecipients: [],
});

const dropSwitchedOff = (
  journal: AlarmJournalValue,
  { sources }: typeof AlarmFacts.Type
): AlarmJournalValue => {
  const watched = ({ key }: { readonly key: string }) =>
    !switchedOff(sources, key);

  return {
    ...journal,
    alarms: Object.fromEntries(
      Object.entries(journal.alarms).filter(([key]) => watched({ key }))
    ),
    ...(switchedOff(sources, "instance.down")
      ? { instanceRecipients: [] }
      : undefined),
    mailRecipients: Object.fromEntries(
      Object.entries(journal.mailRecipients ?? {}).filter(([key]) =>
        watched({ key })
      )
    ),
    notices: journal.notices.filter(watched),
    pending: journal.pending.filter(watched),
  };
};

const retireStrandedMail = (
  journal: AlarmJournalValue,
  facts: typeof AlarmFacts.Type,
  now: number
): AlarmJournalValue => {
  const quiet = quietMailNames(facts, now);

  const discard = (key: string) => {
    const prefix = ["mail.owner/", "mail.stranded/"].find((item) =>
      key.startsWith(item)
    );

    if (prefix === undefined) {
      return false;
    }

    const name = key.slice(prefix.length);
    const state = journal.alarms[key];

    return (
      quiet.has(name) ||
      mailObservationExpired(name, state, facts, now) ||
      (prefix === "mail.stranded/" && state?.context.severity === "critical")
    );
  };

  return {
    ...journal,
    alarms: Object.fromEntries(
      Object.entries(journal.alarms).filter(([key]) => !discard(key))
    ),
    mailRecipients: Object.fromEntries(
      Object.entries(journal.mailRecipients ?? {}).filter(
        ([key, recipients]) => recipients.length > 0 && !discard(key)
      )
    ),
    notices: journal.notices.filter((notice) => !discard(notice.key)),
    pages: journal.pages.filter(
      (page) => !page.key.startsWith("mail.stranded/")
    ),
    pending: journal.pending.filter((delivery) => !discard(delivery.key)),
  };
};

const expireClearedMail = (
  journal: AlarmJournalValue,
  now: number
): AlarmJournalValue => {
  const mailCleared = Object.fromEntries(
    [...journal.notices, ...journal.pending].flatMap(({ key }) =>
      key.startsWith("mail.") && journal.alarms[key]?.value !== "firing"
        ? [[key, journal.mailCleared?.[key] ?? now]]
        : []
    )
  );

  const fresh = ({ key }: { readonly key: AlarmKeyValue }) =>
    now - (mailCleared[key] ?? now) < READER_EXISTENCE_MS;

  return {
    ...journal,
    mailCleared,
    notices: journal.notices.filter(fresh),
    pending: journal.pending.filter(fresh),
  };
};

const mailDispatchAllowed = (
  key: AlarmKeyValue,
  facts: typeof AlarmFacts.Type,
  now: number
) => {
  if (!key.startsWith("mail.owner/") && !key.startsWith("mail.stranded/")) {
    return true;
  }

  const item = facts.wakes?.find(
    (seen) =>
      key === `mail.stranded/${seen.name}` || key === `mail.owner/${seen.name}`
  );

  return (
    item !== undefined &&
    item.retired !== true &&
    item.retired !== null &&
    (recentlyExisted(item, now) || unseenButDrained(item, facts, now))
  );
};

const settledDelivery = (
  journal: AlarmJournalValue,
  delivery: typeof Delivery.Type,
  now: number
): AlarmJournalValue => {
  const next = {
    ...journal,
    pending: journal.pending.filter((item) => item !== delivery),
  };

  return delivery.history === true && journal.hosted
    ? { ...next, hosted: { ...journal.hosted, lastSummaryAt: now } }
    : next;
};

const splitRecipients = (
  { key, recipients }: typeof Notice.Type,
  stuck: ReadonlySet<string>
) => ({
  held: recipients.filter((name) => stuck.has(`${key} ${name}`)),
  ready: recipients.filter((name) => !stuck.has(`${key} ${name}`)),
});

const queuePrepared = (
  journal: AlarmJournalValue,
  notice: typeof Notice.Type,
  held: readonly string[],
  prepared: readonly (typeof Delivery.Type)[],
  now: number
): AlarmJournalValue => {
  const history = notice.kind === "history";

  const next = {
    ...journal,
    notices: journal.notices.flatMap((item) => {
      if (item !== notice) {
        return [item];
      }

      return held.length === 0 ? [] : [{ ...item, recipients: held }];
    }),
    pending: [
      ...journal.pending,
      ...(history
        ? prepared.map((item) => ({ ...item, history: true }))
        : prepared),
    ],
  };

  return history && journal.hosted
    ? {
        ...next,
        hosted: {
          ...journal.hosted,
          lastSummaryAt: now,
          reported: journal.hosted.episodes,
        },
      }
    : next;
};

const isOver = (
  { alarms }: AlarmJournalValue,
  { incident, key }: typeof Notice.Type
) =>
  key.startsWith("mail.") &&
  (alarms[key]?.value !== "firing" || alarms[key].context.since !== incident);

const prepareNotices = Effect.fn("Alarm.prepareNotices")(
  function* prepareNotices<R>(
    start: AlarmJournalValue,
    ports: AlarmPorts<R>,
    now: number,
    allowed: (key: AlarmKeyValue) => boolean
  ) {
    let current = start;
    const stuck = new Set<string>();

    for (const notice of current.notices) {
      const { held, ready } = splitRecipients(notice, stuck);

      if ((held.length > 0 && ready.length === 0) || !allowed(notice.key)) {
        continue;
      }

      const prepared = yield* ports
        .prepare(notice.key, ready, notice.text, isOver(current, notice))
        .pipe(Effect.option);

      if (Option.isNone(prepared)) {
        for (const recipient of ready) {
          stuck.add(`${notice.key} ${recipient}`);
        }

        yield* ports.unavailable;
        continue;
      }

      current = queuePrepared(current, notice, held, prepared.value, now);
      yield* ports.save(current);
    }

    return current;
  }
);

const sendPending = Effect.fn("Alarm.sendPending")(function* sendPending<R>(
  start: AlarmJournalValue,
  ports: AlarmPorts<R>,
  now: number,
  allowed: (key: AlarmKeyValue) => boolean
) {
  let current = start;
  const blocked = new Set<string>();
  const rerouted = new Set<string>();
  const added: (typeof Delivery.Type)[] = [];

  for (const delivery of current.pending) {
    if (blocked.has(delivery.recipient) || !allowed(delivery.key)) {
      continue;
    }

    const result = yield* ports.send(delivery).pipe(
      Effect.as("sent" as const),
      Effect.catchTag("AlarmRefused", (refusal) => Effect.succeed(refusal)),
      Effect.catch(() => Effect.succeed("failed" as const))
    );

    if (result === "failed") {
      blocked.add(delivery.recipient);
      yield* ports.unavailable;
      continue;
    }

    current = settledDelivery(current, delivery, now);

    if (
      result !== "sent" &&
      !isHostedKey(delivery.key) &&
      result.successor !== undefined &&
      delivery.text !== undefined &&
      !rerouted.has(result.successor)
    ) {
      rerouted.add(result.successor);

      const prepared = yield* ports
        .prepare(delivery.key, [result.successor], delivery.text, false)
        .pipe(Effect.option);

      if (Option.isSome(prepared)) {
        added.push(...prepared.value);
      } else {
        yield* ports.unavailable;
      }
    }

    yield* ports.save(current);
  }

  if (added.length > 0) {
    current = { ...current, pending: [...current.pending, ...added] };
    yield* ports.save(current);
  }

  return current;
});

const mailRecoveryRecipients = (
  journal: AlarmJournalValue,
  key: AlarmKeyValue,
  kind: string
) =>
  key.startsWith("mail.") && kind === "clear"
    ? (journal.mailRecipients?.[key] ?? [])
    : [];

const supersedeMail = (
  journal: AlarmJournalValue,
  { key, kind, recipients }: typeof Notice.Type
): AlarmJournalValue => {
  if (
    !key.startsWith("mail.") ||
    kind !== "fire" ||
    journal.alarms[key]?.value === "firing"
  ) {
    return journal;
  }

  return {
    ...journal,
    notices: journal.notices.flatMap((item) => {
      if (item.key !== key) {
        return [item];
      }

      const untold = item.recipients.filter(
        (recipient) => !recipients.includes(recipient)
      );

      return untold.length === 0 ? [] : [{ ...item, recipients: untold }];
    }),
    pending: journal.pending.filter(
      (item) => item.key !== key || !recipients.includes(item.recipient)
    ),
  };
};

const rememberMailRecipients = (
  journal: AlarmJournalValue,
  notice: typeof Notice.Type
): AlarmJournalValue =>
  notice.key.startsWith("mail.")
    ? {
        ...journal,
        mailRecipients: {
          ...journal.mailRecipients,
          [notice.key]:
            notice.kind === "clear"
              ? []
              : [
                  ...new Set([
                    ...(journal.mailRecipients?.[notice.key] ?? []),
                    ...notice.recipients,
                  ]),
                ],
        },
      }
    : journal;

const observedKeys = (
  journal: AlarmJournalValue,
  readings: Partial<Record<AlarmKeyValue, AlarmReadingValue>>
) =>
  [
    ...new Set([
      ...alarmKeys,
      ...Object.keys(journal.alarms),
      ...Object.keys(readings),
    ]),
  ]
    .filter(Schema.is(AlarmKey))
    .filter((key) => key !== "wake.unacked");

const isAlarmKey = Schema.is(AlarmKey);

export const deskWakeReadings = (journal: AlarmJournalValue) => {
  const readings: Partial<Record<AlarmKeyValue, AlarmReadingValue>> = {};

  for (const [key, reading] of Object.entries(
    journal.wakeOnMail?.readings ?? {}
  )) {
    if (isAlarmKey(key)) {
      readings[key] = reading;
    }
  }

  return readings;
};

export const firingKeys = (journal: AlarmJournalValue) =>
  Object.entries(journal.alarms)
    .filter(([, state]) => state.value === "firing")
    .map(([key]) => key);

const openWakeNames = (journal: AlarmJournalValue) =>
  firingKeys(journal).flatMap((key) =>
    key.startsWith("mail.wake/") ? [key.slice("mail.wake/".length)] : []
  );

export type DeskHealthRead<R> = (
  names: readonly string[],
  cycle: number
) => Effect.Effect<readonly DeskWakeSighting[] | null, never, R>;

const saved = Effect.fn("Alarm.saveDeskWake")(function* saved<R>(
  journal: AlarmJournalValue,
  wakeOnMail: DeskWakeStateValue,
  ports: AlarmPorts<R>
) {
  const next = { ...journal, wakeOnMail };

  yield* ports.save(next);

  return next;
});

const observeDeskWake = Effect.fn("Alarm.observeDeskWake")(
  function* observeDeskWake<R, R2>(
    journal: AlarmJournalValue,
    read: DeskHealthRead<R2>,
    settings: AlarmSettingsValue,
    ports: AlarmPorts<R>
  ) {
    const configured = settings.wakeOnMail ?? [];
    const { deskWake } = ports;

    if (deskWake === undefined) {
      return journal;
    }

    const now = yield* Clock.currentTimeMillis;
    const prior = journal.wakeOnMail ?? emptyDeskWake;

    const drops =
      deskWake.drops === undefined
        ? []
        : yield* deskWake.drops(new Set(Object.keys(prior.seen ?? {})), now);

    const registered = applySleepDrops(prior, drops, now);

    yield* Effect.forEach(
      registered.logs,
      ({ action, name, reason }) =>
        Console.log(
          JSON.stringify({ action, name, reason, source: "desk_wake" })
        ),
      { discard: true }
    );

    const names = readNames(configured, registered.state);

    const left = openWakeNames(journal).filter((name) => !names.includes(name));

    if (
      names.length === 0 &&
      drops.length === 0 &&
      left.length === 0 &&
      journal.wakeOnMail === undefined
    ) {
      return journal;
    }

    const state = clearDesks(registered.state, left);
    const cycle = state.lookups ?? 0;
    const sightings = names.length === 0 ? [] : yield* read(names, cycle);

    const wakeOnMail = yield* collectDeskWake(
      configured,
      sightings,
      names.length === 0
        ? state
        : { ...state, lookups: (cycle + 1) % 1_000_000_000 },
      now,
      deskWake,
      (pending) => ports.save({ ...journal, wakeOnMail: pending })
    );

    return yield* saved(journal, wakeOnMail, ports);
  }
);

const alarmPage = (
  pages: AlarmJournalValue["pages"],
  key: AlarmKeyValue,
  before: Parameters<typeof advanceAlarm>[0],
  next: ReturnType<typeof advanceAlarm>,
  reading: AlarmReadingValue,
  now: number
) => {
  if (isHostedKey(key)) {
    return null;
  }

  const incident = next.state.context.since;

  if (pageDue(pages, key, before, next.state, reading, now)) {
    return {
      event: { at: now, incident, key },
      text: alarmText(
        key,
        next.state,
        now,
        reading.status === "firing" ? reading.evidence : "",
        false
      ),
    };
  }

  if (next.notice === "clear" && paged(pages, key, incident)) {
    return {
      event: { at: now, incident, key, kind: "clear" as const },
      text: clearPageText(key, incident, now),
    };
  }

  return null;
};

const renotifyMs = (
  settings: AlarmSettingsValue,
  key: AlarmKeyValue,
  reading: AlarmReadingValue,
  untold: readonly string[]
) => {
  if (reading.status === "firing" && reading.remind === false) {
    return Number.POSITIVE_INFINITY;
  }

  if (key === "alarm.unwatched") {
    return untold.length > 0 ? 0 : UNWATCHED_RENOTIFY_MS;
  }

  if (key === "cache.rewrites") {
    return CACHE_REPEAT_MS;
  }

  return (settings.renotifyMinutes ?? 120) * 60_000;
};

const rememberTold = (
  journal: AlarmJournalValue,
  { key, kind }: typeof Notice.Type,
  untold: readonly string[]
): AlarmJournalValue => {
  const { watch } = journal.sources;

  return key !== "alarm.unwatched" || kind !== "fire" || watch === undefined
    ? journal
    : {
        ...journal,
        sources: {
          ...journal.sources,
          watch: { ...watch, told: [...watch.told, ...untold] },
        },
      };
};

const rememberHeld = (
  prior: AlarmJournalValue,
  journal: AlarmJournalValue,
  { key, kind }: typeof Notice.Type,
  facts: typeof AlarmFacts.Type,
  now: number
): AlarmJournalValue => {
  const { heldReaders } = journal.sources;

  return key !== "readers.stuck" || kind !== "fire" || heldReaders === undefined
    ? journal
    : {
        ...journal,
        sources: {
          ...journal.sources,
          heldReaders: rememberToldLetters(
            heldReaders,
            facts,
            now,
            prior.sources.heldReaders
          ),
        },
      };
};

export const withReaderHosts = (
  facts: typeof AlarmFacts.Type,
  readerHosts: ReaderHostsValue | undefined
) => ({
  ...facts,
  ...(readerHosts === undefined ? undefined : { readerHosts }),
});

const queueTrafficNotices = (
  journal: AlarmJournalValue,
  facts: typeof AlarmFacts.Type,
  settings: AlarmSettingsValue,
  now: number
): AlarmJournalValue => {
  const known = new Set(journal.trafficNotices);
  const feed = facts.mailboxFeed;

  const gaps = (feed?.gaps ?? []).flatMap((gap) => {
    const notices = [];

    if (!known.has(gap.id)) {
      notices.push({
        at: gap.at,
        id: gap.id,
        text:
          gap.reason === "expired"
            ? trafficEvidence(gap)
            : `${trafficEvidence(gap)}. The reader stays stopped until someone requests a restart. Inspect with node stacks/nest/cli.ts alarm-resume-gap`,
      });
    }

    const id = `${gap.id}:day`;
    const due = gap.at + 86_400_000;

    if (feed?.recovering === gap.id && now >= due && !known.has(id)) {
      notices.push({
        at: due,
        id,
        text: `Traffic still hasn't caught up after a day. Check gap ${gap.id} with the desk`,
      });
    }

    return notices;
  });

  if (gaps.length === 0) {
    return journal;
  }

  const key = "readers.traffic-gap" as const;
  const recipients = alarmRecipients(settings, key, "warn");

  return {
    ...journal,
    notices: [
      ...journal.notices,
      ...gaps.map((gap) => ({
        incident: gap.at,
        key,
        kind: "fire" as const,
        recipients,
        text: `${key} warn: ${gap.text}. SR 🐀`,
      })),
    ],
    trafficNotices: [...known, ...gaps.map((gap) => gap.id)],
  };
};

const trafficOnly = (key: AlarmKeyValue) => key === "readers.traffic-gap";

const dispatchTraffic = Effect.fn("Alarm.dispatchTraffic")(
  function* dispatchTraffic<R>(
    facts: typeof AlarmFacts.Type,
    settings: AlarmSettingsValue,
    ports: AlarmPorts<R>,
    now: number
  ) {
    if ((facts.mailboxFeed?.gaps?.length ?? 0) === 0) {
      return;
    }

    const { traffic } = ports;

    if (traffic === undefined) {
      yield* ports.unavailable;

      return;
    }

    const prior = yield* traffic.load;
    const queued = queueTrafficNotices(prior, facts, settings, now);
    const separate = { ...ports, save: traffic.save };

    if (queued !== prior) {
      yield* separate.save(queued);
    }

    const prepared = yield* prepareNotices(queued, separate, now, trafficOnly);
    yield* sendPending(prepared, separate, now, trafficOnly);
  }
);

export const alarmCycle = Effect.fn("Alarm.cycle")(function* alarmCycle<R>(
  start: AlarmJournalValue,
  facts: typeof AlarmFacts.Type,
  now: number,
  settings: AlarmSettingsValue,
  ports: AlarmPorts<R>
) {
  const prior = resetHosted(
    expireClearedMail(
      retireStrandedMail(
        dropSwitchedOff(retireAlarms(start), facts),
        facts,
        now
      ),
      now
    ),
    settings.hostedTarget
  );

  const observation = observeAlarms(
    prior.sources,
    facts,
    now,
    firingKeys(prior)
  );

  const sendPage = settings.page === undefined ? undefined : ports.page;

  let current: AlarmJournalValue = {
    ...prior,
    ...(prior.maintenance === undefined
      ? undefined
      : {
          maintenance: prior.maintenance.filter(
            (item) => now - item.at < 86_400_000
          ),
        }),
    pages: prior.pages.filter(
      (page) =>
        now - page.at < 86_400_000 ||
        (page.incident !== undefined &&
          prior.alarms[page.key]?.value === "firing" &&
          prior.alarms[page.key]?.context.since === page.incident)
    ),
    sources: observation.sources,
  };

  const { history, readings, untold } = watchSources(
    withReaderHosts(facts, observation.sources.readerHosts),
    { ...observation.readings, ...deskWakeReadings(current) },
    prior.sources.watch,
    now
  );

  if (history !== undefined) {
    current = { ...current, sources: { ...current.sources, watch: history } };
  }

  yield* ports.save(current);

  for (const key of observedKeys(current, readings)) {
    const reading = readings[key];

    if (reading === undefined) {
      continue;
    }

    if (reading.status === "maintenance") {
      current = noticeMaintenance(current, key, reading, now);
      continue;
    }

    if (isHostedKey(key)) {
      current = trackHosted(current, settings, facts.hosted, now);

      if (deferHostedClear(current, key, reading)) {
        continue;
      }
    }

    const before = current.alarms[key] ?? emptyAlarm;

    const next = advanceAlarm(
      before,
      reading,
      now,
      renotifyMs(settings, key, reading, untold)
    );

    if (sendPage !== undefined) {
      const page = alarmPage(current.pages, key, before, next, reading, now);

      if (page !== null) {
        current = { ...current, pages: [...current.pages, page.event] };
        yield* ports.save(current);
        yield* sendPage(page.text).pipe(Effect.catch(() => ports.unavailable));
      }
    }

    if (next.notice === "none") {
      current = withAlarmState(current, key, next.state);
      continue;
    }

    const text = alarmText(
      key,
      next.state,
      now,
      reading.status === "firing" ? reading.evidence : "",
      next.notice === "clear"
    );

    const notice = {
      incident: next.state.context.since,
      key,
      kind: next.notice,
      recipients: [
        ...new Set([
          ...alarmRecipients(
            settings,
            key,
            next.state.context.severity,
            exposedDownInstances(facts, now).map((instance) => instance.name)
          ),
          ...(reading.status === "firing" ? (reading.recipients ?? []) : []),
          ...instanceRecoveryRecipients(current, key, next.notice),
          ...mailRecoveryRecipients(current, key, next.notice),
        ]),
      ],
      text,
    };

    current = rememberTold(current, notice, untold);
    current = rememberHeld(prior, current, notice, facts, now);
    current = countHostedNotice(current, key, next.notice);
    current = rememberMailRecipients(supersedeMail(current, notice), notice);

    const notices = current.notices.filter(
      (item) =>
        !(
          item.key === key &&
          item.kind === notice.kind &&
          item.incident === notice.incident
        )
    );

    current = rememberInstanceRecipients(
      {
        ...withAlarmState(current, key, next.state),
        notices: [...notices, notice],
      },
      notice
    );
    yield* ports.save(current);
  }

  yield* ports.save(current);

  const allowed = (key: AlarmKeyValue) => mailDispatchAllowed(key, facts, now);

  current = yield* prepareNotices(current, ports, now, allowed);
  current = yield* sendPending(current, ports, now, allowed);
  yield* dispatchTraffic(facts, settings, ports, now).pipe(
    Effect.catch(() => ports.unavailable)
  );

  return current;
});

export const runAlarmCycle = Effect.fn("Alarm.runCycle")(
  function* runAlarmCycle<E, R, R2, R3>(
    prior: AlarmJournalValue,
    facts: Effect.Effect<typeof AlarmFacts.Type, E, R>,
    deskHealth: DeskHealthRead<R2>,
    settings: AlarmSettingsValue,
    ports: AlarmPorts<R3>
  ) {
    const [journal, observations] = yield* Effect.all(
      [observeDeskWake(prior, deskHealth, settings, ports), facts],
      { concurrency: "unbounded" }
    );

    const current = yield* alarmCycle(
      journal,
      observations,
      yield* Clock.currentTimeMillis,
      settings,
      ports
    );

    const counts = hostedNoticeLog(prior, current);

    if (counts !== null) {
      yield* Console.log(JSON.stringify(counts));
    }

    return current;
  }
);
