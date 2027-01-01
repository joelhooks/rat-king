import { Schema } from "effect";

import { SecretName } from "../../packages/alchemy-nest/src/secret-source.ts";
import { AgentName, Did } from "../../packages/ratking-client/src/name.ts";
import { RelaySettings } from "./alarm-relay.ts";
import { UplinkHoldSettings } from "./alarm-uplink.ts";

export const ISSUER_FAILURE_CHECKS = 3;

export const ISSUER_FAILURE_SPAN_MS = 120_000;

export const DOCTOR_UNAVAILABLE_SPAN_MS = 900_000;

export const HEALTH_UNAVAILABLE_SPAN_MS = 900_000;

export const INSTANCE_DOWN_CHECKS = 2;

const FixedAlarmKey = Schema.Literals([
  "alarm.unwatched",
  "backup.run",
  "wake.unacked",
  "ship.failed",
  "ship.churn",
  "celld.down",
  "celld.restarted",
  "issuer.broken",
  "doctor.unavailable",
  "readers.crowd",
  "readers.stuck",
  "filer.slots",
  "digest.fail",
  "cache.rewrites",
  "instance.down",
  "backup.restore-drill",
  "backup.sessions-index",
  "recall.flowing-canary",
  "client.drift",
  "relay.front-desk",
  "letters.skipped",
  "store.rewound",
]);

const AgentAlarmKey = Schema.Union([
  Schema.TemplateLiteral(["hosted.unsettled/", AgentName]),
  Schema.TemplateLiteral(["mail.stranded/", AgentName]),
  Schema.TemplateLiteral(["mail.owner/", AgentName]),
  Schema.TemplateLiteral(["mail.wake/", AgentName]),
  Schema.TemplateLiteral(["reader.absent/", AgentName]),
]);

export const LiveAlarmKey = Schema.Union([FixedAlarmKey, AgentAlarmKey]);

export const AlarmKey = Schema.Union([
  FixedAlarmKey,
  Schema.Literals(["quarantine.growth", "readers.traffic-gap"]),
  AgentAlarmKey,
]);

export type AlarmKeyValue = typeof AlarmKey.Type;

const IgnoredAliveProbe = Schema.Struct({
  aliveCommand: Schema.NonEmptyArray(Schema.NonEmptyString),
  name: AgentName,
});

export const ConfiguredWakeTarget = Schema.Struct({
  name: AgentName,
  owner: AgentName,
  page: Schema.optionalKey(Schema.Boolean),
  unackedMinutes: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThan(0))
  ),
});

const LaunchdAlarm = Schema.Struct({
  errorLog: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  node: Schema.NonEmptyString,
  outputLog: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  source: Schema.NonEmptyString,
});

const SystemdPath = Schema.NonEmptyString.check(
  Schema.isPattern(/^\/.*[^\s\\]$|^\/$/u),
  Schema.makeFilter(
    (value) =>
      !/\p{Cc}/u.test(value) ||
      "expected an absolute path without control characters"
  )
);

const MaintenanceStatusPath = SystemdPath.check(
  Schema.isMaxLength(1024),
  Schema.makeFilter(
    (file) =>
      file
        .slice(1)
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== "..") ||
      "expected a normalized absolute status filename"
  )
);

const ServiceAccount = Schema.String.check(
  Schema.isPattern(/^[a-z_][a-z0-9_-]{0,30}$/u),
  Schema.makeFilter(
    (value) => !/\s/u.test(value) || "Expected a system unit account"
  )
);

const SystemdUnit = Schema.Struct({
  errorLog: SystemdPath,
  node: SystemdPath,
  outputLog: SystemdPath,
  path: Schema.NonEmptyString,
  source: SystemdPath,
  unit: Schema.NonEmptyString.check(
    Schema.isPattern(/^[A-Za-z0-9_.-]+\.service$/u)
  ),
});

const NonRootAccount = ServiceAccount.check(
  Schema.makeFilter(
    (value) =>
      value !== "root" || "System supervisor requires a non-root account"
  )
);

const SystemdAlarm = Schema.Union([
  Schema.Struct({
    ...SystemdUnit.fields,
    group: Schema.optionalKey(Schema.Never),
    scope: Schema.optionalKey(Schema.Literal("user")),
    user: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    ...SystemdUnit.fields,
    group: NonRootAccount,
    scope: Schema.Literal("system"),
    user: NonRootAccount,
  }),
]);

export const ConfiguredWakeTargets = Schema.optionalKey(
  Schema.Array(ConfiguredWakeTarget)
);

const ReaderSource = Schema.Union([
  Schema.Struct({
    dir: Schema.NonEmptyString,
    file: Schema.optionalKey(Schema.Never),
    host: Schema.NonEmptyString,
    ssh: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.Struct({
    dir: Schema.optionalKey(Schema.Never),
    file: SystemdPath,
    host: Schema.NonEmptyString,
    ssh: Schema.optionalKey(Schema.Never),
  }),
]);

export type ReaderSourceValue = typeof ReaderSource.Type;

const AlarmSourceSwitches = Schema.Struct({
  doctor: Schema.optionalKey(Schema.Boolean),
  receipts: Schema.optionalKey(Schema.Boolean),
});

const OffReason = Schema.optionalKey(
  Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(500))
);

const SourcesOff = Schema.Struct({
  cacheHealth: OffReason,
  clientVersions: OffReason,
  frontDeskRelay: OffReason,
  hostedTarget: OffReason,
  instances: OffReason,
  mailboxFeed: OffReason,
  readerHeartbeats: OffReason,
  recallCanary: OffReason,
  restarts: OffReason,
  restoreDrillReceipt: OffReason,
  sessionsBackup: OffReason,
  wakeOnMail: OffReason,
  wakeTargets: OffReason,
}).annotate({
  description:
    "Alarm sources this host does without, each with the reason. A source that is neither set up nor listed here raises alarm.unwatched.",
});

export const AlarmSourcesOff = Schema.Struct({
  doctor: Schema.optionalKey(Schema.Literal("off")),
  receipts: Schema.optionalKey(Schema.Literal("off")),
});

export const alarmSourceMetadata = (settings?: AlarmSettingsValue) => {
  const switches = settings?.sources;

  const alarmSources: Partial<
    Record<keyof typeof AlarmSourcesOff.Type, "off">
  > = {};

  for (const source of ["doctor", "receipts"] as const) {
    if (switches?.[source] === false) {
      alarmSources[source] = "off";
    }
  }

  return Object.keys(alarmSources).length === 0 ? {} : { alarmSources };
};

export const HostedTarget = Schema.Struct({
  name: AgentName,
  owner: AgentName,
});

export const isHostedDid = Schema.is(Did);

const AlarmCommon = Schema.Struct({
  broadcast: AgentName,
  cacheHealth: Schema.optionalKey(Schema.NonEmptyString),
  clientVersions: Schema.optionalKey(SystemdPath),
  enabled: Schema.Boolean,
  frontDeskRelay: Schema.optionalKey(RelaySettings),
  hostedReaderSecret: Schema.optionalKey(SecretName),
  hostedTarget: Schema.optionalKey(HostedTarget),
  instances: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.NonEmptyString,
        owner: AgentName,
        page: Schema.optionalKey(Schema.Boolean),
        versionUrl: Schema.NonEmptyString,
      })
    )
  ),
  mailboxFeed: Schema.optionalKey(Schema.Literal(true)),
  maintenanceInbox: Schema.optionalKey(
    Schema.Struct({
      operatorUid: Schema.Int.check(
        Schema.isBetween({ maximum: 4_294_967_294, minimum: 1 })
      ),
      path: SystemdPath,
    })
  ),
  maintenanceLookup: Schema.optionalKey(Schema.Boolean),
  maintenanceStatusPath: Schema.optionalKey(MaintenanceStatusPath),
  musterDesk: AgentName,
  notify: Schema.Struct({
    config: Schema.optionalKey(Schema.NonEmptyString),
    directory: Schema.NonEmptyString,
    secret: Schema.NonEmptyString,
    sender: Schema.optionalKey(AgentName),
  }),
  off: Schema.optionalKey(SourcesOff),
  owners: Schema.Record(Schema.NonEmptyString, AgentName).annotate({
    description:
      "Alarm key or prefix to owning desk, e.g. digest for digest.fail or mail.wake for every mail.wake/<name>.",
  }),
  page: Schema.optionalKey(
    Schema.Struct({
      node: Schema.NonEmptyString,
      script: Schema.NonEmptyString,
    })
  ),
  push: Schema.optionalKey(
    Schema.Struct({
      names: Schema.NonEmptyArray(AgentName),
      secret: SecretName,
    })
  ),
  readerHeartbeats: Schema.optionalKey(Schema.NonEmptyArray(ReaderSource)),
  readers: Schema.optionalKey(Schema.Array(IgnoredAliveProbe)),
  readersHeldMail: Schema.optionalKey(Schema.Literals(["print", "warn"])),
  readersLeasedOnly: Schema.optionalKey(Schema.Boolean),
  recallCanary: Schema.optionalKey(
    Schema.Struct({
      alarmFile: Schema.NonEmptyString,
      receipt: Schema.NonEmptyString,
    })
  ),
  renotifyMinutes: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
  ),
  restoreDrillReceipt: Schema.optionalKey(MaintenanceStatusPath),
  sessionsBackup: Schema.optionalKey(
    Schema.Struct({
      alarmFile: Schema.NonEmptyString,
      receipt: Schema.NonEmptyString,
    })
  ),
  sources: Schema.optionalKey(AlarmSourceSwitches),
  turnRecords: Schema.optionalKey(Schema.Boolean),
  uplinkHold: Schema.optionalKey(UplinkHoldSettings),
  wakeOnMail: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ name: AgentName, waker: Schema.optionalKey(AgentName) })
    )
  ),
  wakeTargets: ConfiguredWakeTargets,
  wakeUnackedMinutes: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0))
  ),
});

const operatorPush = Schema.makeFilter<typeof AlarmCommon.Type>(
  ({ notify, push }) =>
    notify.sender === undefined ||
    push === undefined ||
    "alarm.push requires the default operator sender; omit alarm.notify.sender or remove alarm.push"
);

const needsTrafficOwner = Schema.makeFilter<typeof AlarmCommon.Type>(
  ({ mailboxFeed, owners }) =>
    mailboxFeed !== true ||
    (owners["readers.traffic-gap"] ?? owners.readers) !== undefined ||
    "alarm.mailboxFeed needs alarm.owners.readers or an exact traffic-gap owner"
);

const heldMailNeedsLease = Schema.makeFilter<typeof AlarmCommon.Type>(
  ({ mailboxFeed, readersHeldMail, readersLeasedOnly }) =>
    readersHeldMail === undefined ||
    (mailboxFeed === true && readersLeasedOnly === true) ||
    "alarm.readersHeldMail needs alarm.readersLeasedOnly: true and alarm.mailboxFeed: true"
);

export const LaunchdAlarmSettings = Schema.Struct({
  ...AlarmCommon.fields,
  frontDeskRelay: Schema.optionalKey(Schema.Never),
  launchd: LaunchdAlarm,
  systemd: Schema.optionalKey(Schema.Never),
}).check(operatorPush, heldMailNeedsLease, needsTrafficOwner);

export const SystemdAlarmSettings = Schema.Struct({
  ...AlarmCommon.fields,
  launchd: Schema.optionalKey(Schema.Never),
  systemd: SystemdAlarm,
}).check(operatorPush, heldMailNeedsLease, needsTrafficOwner);

export const AlarmSettings = Schema.Union([
  LaunchdAlarmSettings,
  SystemdAlarmSettings,
]);

export type AlarmSettingsValue = typeof AlarmSettings.Type;

export const Severity = Schema.Literals(["warn", "critical"]);

export const AlarmReading = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ok") }),
  Schema.Struct({ status: Schema.Literal("off") }),
  Schema.Struct({
    evidence: Schema.optionalKey(Schema.String),
    status: Schema.Literal("unknown"),
  }),
  Schema.Struct({
    attempt: Schema.optionalKey(Schema.String),
    evidence: Schema.String,
    recipients: Schema.optionalKey(Schema.Array(AgentName)),
    remind: Schema.optionalKey(Schema.Literal(false)),
    severity: Severity,
    status: Schema.Literal("firing"),
  }),
  Schema.Struct({
    evidence: Schema.String,
    recipients: Schema.Array(AgentName),
    status: Schema.Literal("maintenance"),
    windows: Schema.Array(Schema.String),
  }),
]);

export type AlarmReadingValue = typeof AlarmReading.Type;

export const AlarmContext = Schema.Struct({
  lastSent: Schema.Finite,
  severity: Severity,
  since: Schema.Finite,
});

export const AlarmState = Schema.Struct({
  attempt: Schema.optionalKey(Schema.String),
  context: AlarmContext,
  value: Schema.Literals(["ok", "firing", "recovered"]),
});

export type AlarmStateValue = typeof AlarmState.Type;

export const alarmKeys: readonly AlarmKeyValue[] = [
  "alarm.unwatched",
  "backup.run",
  "wake.unacked",
  "ship.failed",
  "ship.churn",
  "celld.down",
  "celld.restarted",
  "issuer.broken",
  "doctor.unavailable",
  "readers.crowd",
  "readers.stuck",
  "filer.slots",
  "digest.fail",
  "cache.rewrites",
  "instance.down",
  "backup.restore-drill",
  "backup.sessions-index",
  "recall.flowing-canary",
  "client.drift",
  "relay.front-desk",
  "letters.skipped",
  "store.rewound",
];
