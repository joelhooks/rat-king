import { DateTime, Schema } from "effect";

import {
  READER_STUCK_MS,
  readerVerdict,
} from "../../packages/ratking-client/src/reader-health.ts";
import type { ReaderHeartbeatValue } from "../../packages/ratking-client/src/reader-health.ts";
import { SessionsBackupFact, sessionsBackupReading } from "./alarm-backups.ts";
import { CacheBreach, cacheReading } from "./alarm-cache.ts";
import {
  ClientHolds,
  ClientVersionsFact,
  clientDriftReading,
  trackClientHolds,
} from "./alarm-clients.ts";
import {
  AlarmReading,
  AlarmSourcesOff,
  DOCTOR_UNAVAILABLE_SPAN_MS,
  HEALTH_UNAVAILABLE_SPAN_MS,
  INSTANCE_DOWN_CHECKS,
  ISSUER_FAILURE_CHECKS,
  ISSUER_FAILURE_SPAN_MS,
  LiveAlarmKey,
} from "./alarm-config.ts";
import type { AlarmReadingValue } from "./alarm-config.ts";
import {
  HeldReaders,
  heldReaders,
  heldUnknown,
  isNamedReader,
  leasedHealth,
} from "./alarm-held-mail.ts";
import { HostedFact, hostedReadings } from "./alarm-hosted.ts";
import { FeedFact, feedReadings } from "./alarm-letter-readings.ts";
import {
  MAILBOX_INSTANCE,
  MaintenanceWindow,
  backupCover,
  coveringWindow,
  coversOf,
  maintenanceEvidence,
  overranWindow,
  overrunEvidence,
} from "./alarm-maintenance.ts";
import type { Cover } from "./alarm-maintenance.ts";
import {
  HostReads,
  ReaderHosts,
  readersSettled,
  trackReaderHosts,
} from "./alarm-reader-hosts.ts";
import { readerRecovering } from "./alarm-reader-windows.ts";
import { RecallCanaryFact, recallCanaryReading } from "./alarm-recall.ts";
import {
  RelayFact,
  RelayHistory,
  relayReading,
  trackRelay,
} from "./alarm-relay.ts";
import {
  RestoreDrillFact,
  restoreDrillReading,
} from "./alarm-restore-drill.ts";
import {
  forgetGoneTargets,
  mailReadings,
  rememberMailTargets,
} from "./alarm-stranded.ts";
import {
  UplinkFact,
  UplinkLoss,
  holdUplink,
  uplinkHolds,
} from "./alarm-uplink.ts";
import { WakeSighting, WakeTarget } from "./alarm-wakes.ts";
import { CutCheck, SourceStatuses, WatchHistory } from "./alarm-watched.ts";
import { Sha, ShipReceipt } from "./ship-config.ts";
import { sanitizeCandidateStderr } from "./ship-diagnostics.ts";
import {
  rememberStopMemory,
  StopMemory,
  stopMemoryChecks,
  StopMemoryHistory,
} from "./stop-memory.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const DeployMarker = Schema.Struct({
  phase: Schema.Literals(["restarting", "done"]),
  sha: Schema.optionalKey(Sha),
  started: Schema.Finite,
});

export const ReaderSighting = Schema.Struct({
  heldSince: Schema.optionalKey(Schema.Finite),
  host: Schema.String,
  idleSeconds: Count,
  lastError: Schema.NullOr(Schema.String),
  lastReason: Schema.optionalKey(Schema.String),
  name: Schema.String,
  owner: Schema.NullOr(Schema.String),
  session: Schema.optionalKey(Schema.String),
  state: Schema.String,
  verdict: Schema.Literals(["running", "stuck"]),
});

export type ReaderSightingValue = typeof ReaderSighting.Type;

export const sightReaders = (
  host: string,
  beats: readonly {
    readonly alive: boolean;
    readonly beat: ReaderHeartbeatValue;
  }[],
  now: number
): ReaderSightingValue[] =>
  beats.flatMap(({ alive, beat }) => {
    const verdict = readerVerdict(beat, alive, now);

    if (verdict === "stale") {
      return [];
    }

    const progress = DateTime.toEpochMillis(
      beat.lastConsumeOk ?? beat.startedAt
    );

    return [
      {
        ...(beat.leaseHeldSince === null
          ? undefined
          : { heldSince: DateTime.toEpochMillis(beat.leaseHeldSince) }),
        host,
        idleSeconds: Math.max(0, Math.floor((now - progress) / 1000)),
        lastError: beat.lastError,
        ...(beat.lastReason === undefined
          ? undefined
          : { lastReason: beat.lastReason }),
        name: beat.name,
        owner: beat.owner ?? null,
        ...(beat.session === undefined ? undefined : { session: beat.session }),
        state: beat.state,
        verdict,
      },
    ];
  });

export const InstanceHealth = Schema.Union([
  Schema.Struct({
    name: Schema.NonEmptyString,
    page: Schema.optionalKey(Schema.Boolean),
    status: Schema.Literal("ok"),
  }),
  Schema.Struct({
    name: Schema.NonEmptyString,
    page: Schema.optionalKey(Schema.Boolean),
    reason: Schema.NonEmptyString,
    status: Schema.Literal("down"),
  }),
]);

export const BackupWindow = Schema.Struct({
  end: Schema.NullOr(Schema.Finite),
  start: Schema.Finite,
});

const CelldSighting = Schema.Struct({
  entered: Schema.String,
  pid: Count,
});

export const WindowReceipt = Schema.Struct({
  approval: Schema.NonEmptyString,
  celldAfter: Schema.NullOr(CelldSighting),
  celldBefore: CelldSighting,
  end: Schema.Finite,
  kind: Schema.Literal("window"),
  reason: Schema.NonEmptyString,
  result: Schema.Literals(["success", "failed"]),
  start: Schema.Finite,
});

export const AlarmFacts = Schema.Struct({
  alarmSources: Schema.optionalKey(AlarmSourcesOff),
  backup: Schema.optionalKey(Schema.NullOr(BackupWindow)),
  backupRun: Schema.optionalKey(AlarmReading),
  cacheBreaches: Schema.NullOr(Schema.Array(CacheBreach)),
  churnLimit: Schema.optionalKey(Schema.Int),
  clientVersions: Schema.optionalKey(
    Schema.Union([Schema.Literal("off"), ClientVersionsFact])
  ),
  deploy: Schema.NullOr(DeployMarker),
  deployKnown: Schema.Boolean,
  digest: Schema.NullOr(Schema.Literals(["ok", "warn", "fail"])),
  doctor: Schema.Boolean,
  doctorFinished: Schema.optionalKey(Schema.Boolean),
  doctorReasons: Schema.optionalKey(Schema.Array(Schema.String)),
  entered: Schema.NullOr(Schema.Finite),
  failed: Schema.optionalKey(Schema.Array(Schema.String)),
  frontDeskRelay: Schema.optionalKey(
    Schema.Union([Schema.Literal("off"), RelayFact])
  ),
  health: Schema.NullOr(Schema.Int),
  heldReaders: Schema.optionalKey(HeldReaders),
  hosted: Schema.optionalKey(HostedFact),
  instances: Schema.optionalKey(Schema.Array(InstanceHealth)),
  mailboxFeed: Schema.optionalKey(Schema.NullOr(FeedFact)),
  maintenance: Schema.optionalKey(Schema.Array(MaintenanceWindow)),
  measurementFailed: Schema.Boolean,
  readers: Schema.NullOr(
    Schema.Struct({
      complete: Schema.Boolean,
      hosts: Schema.optionalKey(HostReads),
      seen: Schema.Array(ReaderSighting),
    })
  ),
  readersHeldMail: Schema.optionalKey(Schema.Literals(["print", "warn"])),
  readersLeasedOnly: Schema.optionalKey(Schema.Literal(true)),
  recallCanary: Schema.optionalKey(
    Schema.Union([Schema.Literal("off"), Schema.NullOr(RecallCanaryFact)])
  ),
  receipts: Schema.Array(ShipReceipt),
  receiptsKnown: Schema.Boolean,
  restoreDrill: Schema.optionalKey(RestoreDrillFact),
  sessionsBackup: Schema.optionalKey(
    Schema.Union([Schema.Literal("off"), Schema.NullOr(SessionsBackupFact)])
  ),
  slots: Schema.NullOr(Schema.Struct({ free: Count, max: Count })),
  sources: Schema.optionalKey(SourceStatuses),
  stopMemory: Schema.optionalKey(Schema.NullOr(StopMemory)),
  uplink: Schema.optionalKey(UplinkFact),
  wakes: Schema.optionalKey(Schema.NullOr(Schema.Array(WakeSighting))),
  wakesCut: Schema.optionalKey(CutCheck),
  windows: Schema.optionalKey(Schema.Array(WindowReceipt)),
});

export const SourceState = Schema.Struct({
  clientHolds: Schema.optionalKey(ClientHolds),
  doctorFailureSince: Schema.optionalKey(Schema.Finite),
  doctorMisses: Schema.optionalKey(Count),
  doctorUnavailableCount: Schema.optionalKey(Count),
  doctorUnavailableReason: Schema.optionalKey(Schema.String),
  doctorUnavailableSince: Schema.optionalKey(Schema.Finite),
  downChecks: Count,
  entered: Schema.NullOr(Schema.Finite),
  frontDeskRelay: Schema.optionalKey(RelayHistory),
  healthUnavailableCount: Schema.optionalKey(Count),
  healthUnavailableSince: Schema.optionalKey(Schema.Finite),
  heldReaders: Schema.optionalKey(HeldReaders),
  instanceDownChecks: Schema.optionalKey(Schema.Record(Schema.String, Count)),
  lastUp: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  measurementMaintenance: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        at: Schema.Finite,
        evidence: Schema.String,
        until: Schema.Finite,
      })
    )
  ),
  measurementMisses: Schema.optionalKey(Count),
  preStopHistory: Schema.optionalKey(StopMemoryHistory),
  readerHosts: Schema.optionalKey(ReaderHosts),
  unexplained: Schema.Array(Schema.Finite),
  uplinkLoss: Schema.optionalKey(UplinkLoss),
  wakeTargets: Schema.optionalKey(Schema.Array(WakeTarget)),
  watch: Schema.optionalKey(WatchHistory),
});

export const emptySources: typeof SourceState.Type = {
  downChecks: 0,
  entered: null,
  unexplained: [],
  wakeTargets: [],
};

export const Readings = Schema.Record(LiveAlarmKey, AlarmReading);

const off: AlarmReadingValue = { status: "off" };

const ok: AlarmReadingValue = { status: "ok" };

const unknown: AlarmReadingValue = { status: "unknown" };

const firing = (
  severity: "warn" | "critical",
  evidence: string
): AlarmReadingValue => ({ evidence, severity, status: "firing" });

export const RESTART_MEMORY_MS = 3_600_000;

export const deployWindow = (facts: typeof AlarmFacts.Type, now: number) => {
  const { deploy } = facts;

  return (
    deploy?.phase === "restarting" &&
    now >= deploy.started * 1000 &&
    now - deploy.started * 1000 < 180_000 &&
    !facts.receipts.some(
      (receipt) => receipt.sha === deploy.sha && receipt.end >= deploy.started
    )
  );
};

const trackDoctorAvailability = (
  prior: typeof SourceState.Type,
  facts: typeof AlarmFacts.Type,
  now: number
) => {
  if (
    facts.alarmSources?.doctor !== "off" &&
    facts.doctorFinished === false &&
    !facts.doctor
  ) {
    return {
      doctorUnavailableCount: (prior.doctorUnavailableCount ?? 0) + 1,
      doctorUnavailableReason:
        (facts.doctorReasons ?? []).join("; ") || "no reason reported",
      doctorUnavailableSince: prior.doctorUnavailableSince ?? now,
    };
  }

  return prior.doctorUnavailableCount === undefined
    ? {}
    : {
        doctorUnavailableCount: prior.doctorUnavailableCount,
        doctorUnavailableReason:
          prior.doctorUnavailableReason ?? "no reason reported",
      };
};

const healthUnavailable = (facts: typeof AlarmFacts.Type) =>
  (facts.failed ?? []).includes("health");

const trackHealthAvailability = (
  prior: typeof SourceState.Type,
  facts: typeof AlarmFacts.Type,
  now: number
) => {
  if (healthUnavailable(facts)) {
    return {
      healthUnavailableCount: (prior.healthUnavailableCount ?? 0) + 1,
      healthUnavailableSince: prior.healthUnavailableSince ?? now,
    };
  }

  return prior.healthUnavailableCount === undefined
    ? {}
    : { healthUnavailableCount: prior.healthUnavailableCount };
};

const healthOverdue = (
  sources: Pick<typeof SourceState.Type, "healthUnavailableSince">,
  now: number
) =>
  sources.healthUnavailableSince !== undefined &&
  now - sources.healthUnavailableSince >= HEALTH_UNAVAILABLE_SPAN_MS;

const countedFailure = (
  facts: typeof AlarmFacts.Type,
  sources: Pick<typeof SourceState.Type, "healthUnavailableSince">,
  now: number
) =>
  facts.measurementFailed &&
  (!healthUnavailable(facts) ||
    (facts.failed ?? []).some((name) => name !== "health") ||
    healthOverdue(sources, now));

const trackDoctorFailures = (
  prior: typeof SourceState.Type,
  facts: typeof AlarmFacts.Type,
  now: number
) => {
  if (
    facts.alarmSources?.doctor === "off" ||
    facts.doctor ||
    facts.doctorFinished === false
  ) {
    return {};
  }

  return {
    doctorFailureSince: prior.doctorFailureSince ?? now,
    doctorMisses: Math.min(
      (prior.doctorMisses ?? 0) + 1,
      ISSUER_FAILURE_CHECKS
    ),
  };
};

const trackSources = (
  prior: typeof SourceState.Type,
  facts: typeof AlarmFacts.Type,
  now: number
): typeof SourceState.Type => {
  const explains = (instant: number) =>
    facts.receipts.some(
      (receipt) =>
        receipt.start * 1000 <= instant && receipt.end * 1000 >= instant
    ) ||
    (facts.windows ?? []).some(
      (window) => window.start * 1000 <= instant && window.end * 1000 >= instant
    ) ||
    coversOf(facts, MAILBOX_INSTANCE).some(
      (cover) => cover.start <= instant && cover.end >= instant
    );

  const unexplained = prior.unexplained.filter(
    (instant) => !explains(instant) && now - instant < RESTART_MEMORY_MS
  );

  if (
    facts.entered !== null &&
    prior.entered !== null &&
    facts.entered > prior.entered &&
    !explains(facts.entered)
  ) {
    unexplained.push(facts.entered);
  }

  const lastUp = {
    ...prior.lastUp,
    ...(facts.health === 200 ? { [MAILBOX_INSTANCE]: now } : undefined),
    ...Object.fromEntries(
      (facts.instances ?? [])
        .filter((instance) => instance.status === "ok")
        .map((instance) => [instance.name, now])
    ),
  };

  const watched = Object.fromEntries(
    Object.entries(lastUp).filter(
      ([instance]) => coversOf(facts, instance).length > 0
    )
  );

  const health = trackHealthAvailability(prior, facts, now);

  const base = {
    ...trackDoctorAvailability(prior, facts, now),
    ...health,
    ...trackDoctorFailures(prior, facts, now),
    downChecks:
      !facts.deployKnown || deployWindow(facts, now) || facts.health === 200
        ? 0
        : Math.min(prior.downChecks + 1, 2),
    entered: facts.entered ?? prior.entered,
    ...(Object.keys(watched).length === 0 ? undefined : { lastUp: watched }),
    unexplained,
  };

  const measured: typeof SourceState.Type = countedFailure(facts, health, now)
    ? {
        ...base,
        measurementMisses: Math.min((prior.measurementMisses ?? 0) + 1, 2),
      }
    : {
        ...base,
        ...(facts.measurementFailed && prior.measurementMisses !== undefined
          ? { measurementMisses: prior.measurementMisses }
          : undefined),
      };

  return facts.instances === undefined || facts.instances.length === 0
    ? measured
    : {
        ...measured,
        instanceDownChecks: Object.fromEntries(
          facts.instances.map((instance) => [
            instance.name,
            instance.status === "down"
              ? Math.min(
                  (prior.instanceDownChecks?.[instance.name] ?? 0) + 1,
                  INSTANCE_DOWN_CHECKS
                )
              : 0,
          ])
        ),
      };
};

const shipReading = (facts: typeof AlarmFacts.Type): AlarmReadingValue => {
  if (!facts.receiptsKnown) {
    return unknown;
  }

  const receipt = facts.receipts.at(-1);

  if (receipt?.result !== "failed") {
    return ok;
  }

  return firing(
    "warn",
    `sha ${receipt.sha}; ${sanitizeCandidateStderr(receipt.stderrTail ?? "")}`
  );
};

export const DEFAULT_CHURN_LIMIT = 3;

const shipChurnReading = (
  facts: typeof AlarmFacts.Type,
  now: number
): AlarmReadingValue => {
  if (!facts.receiptsKnown) {
    return unknown;
  }

  const limit = facts.churnLimit ?? DEFAULT_CHURN_LIMIT;

  const restarts = facts.receipts.filter(
    (receipt) =>
      receipt.celldRestarted === true &&
      now - receipt.end * 1000 < 86_400_000 &&
      receipt.end * 1000 <= now
  ).length;

  return restarts > limit
    ? firing(
        "warn",
        `${restarts} ship restarts in 24h, limit ${limit}; restarts are not blocked`
      )
    : ok;
};

const slotReading = (facts: typeof AlarmFacts.Type): AlarmReadingValue => {
  if (facts.slots === null || facts.slots.max === 0) {
    return unknown;
  }

  const ratio = facts.slots.free / facts.slots.max;

  if (ratio >= 0.1) {
    return ok;
  }

  return firing(
    ratio < 0.05 ? "critical" : "warn",
    `${facts.slots.free}/${facts.slots.max} free slots`
  );
};

const duplicateReader = (
  reader: ReaderSightingValue,
  facts: typeof AlarmFacts.Type,
  now: number
) =>
  reader.state === "SendOnly" &&
  reader.session !== undefined &&
  (facts.wakes ?? []).some((item) => {
    const lease = item.name === reader.name ? item.health?.lease : null;

    return (
      lease !== null &&
      lease !== undefined &&
      lease.expiresAt > now &&
      lease.holder !== reader.session
    );
  });

const leasedAndWaiting = (
  reader: ReaderSightingValue,
  facts: typeof AlarmFacts.Type,
  now: number
) => {
  const health = leasedHealth(reader, facts, now);
  const waitingSince = health?.oldestUndeliveredAt ?? health?.oldestWake?.at;

  return waitingSince !== undefined && now - waitingSince > READER_STUCK_MS;
};

const READER_CROWD = 10;

const CROWD_NAMES = 5;

const STUCK_ADVICE =
  "What to do: send that reader a letter and ask for an answer. If it reads the letter, it drops out of this alarm by itself. If no answer comes and that Pi isn't busy, restart it under the same name on the same machine; the waiting mail stays in the mailbox of that name. While this alarm is open, another reader that gets stuck sends no message of its own and is only named in the next reminder";

type Waited = ReadonlyMap<
  ReaderSightingValue,
  Pick<ReturnType<typeof heldReaders>[number], "minutes" | "since">
>;

const quietFor = (reader: ReaderSightingValue, waited: Waited) =>
  Math.max(reader.idleSeconds, (waited.get(reader)?.minutes ?? 0) * 60);

const describeQuiet = (reader: ReaderSightingValue, waited: Waited) => {
  const letter = waited.get(reader);

  return `idle ${Math.floor(reader.idleSeconds / 60)}m${letter === undefined ? "" : `, a letter waiting ${letter.minutes}m, since ${DateTime.formatIso(DateTime.makeUnsafe(letter.since))}`}`;
};

const crowdEvidence = (
  stuck: readonly ReaderSightingValue[],
  fault: string,
  waited: Waited
) => {
  const longest = stuck
    .toSorted((a, b) => quietFor(b, waited) - quietFor(a, waited))
    .slice(0, CROWD_NAMES);

  return `${stuck.length} live Pi readers ${fault}, probably from one shared fault. Their owners don't get this message. Longest: ${longest
    .map(
      (reader) =>
        `${reader.name} on ${reader.host} ${describeQuiet(reader, waited)}`
    )
    .join("; ")}`;
};

const checkReaders = (facts: typeof AlarmFacts.Type, now: number) => {
  const seen = facts.readers?.seen ?? [];

  const suspects = seen.filter(
    (reader) =>
      reader.verdict === "stuck" &&
      !duplicateReader(reader, facts, now) &&
      !readerRecovering(
        now - reader.idleSeconds * 1000 + READER_STUCK_MS,
        facts,
        now
      )
  );

  if (facts.readersLeasedOnly !== true) {
    return { held: [], idle: suspects, stuck: suspects, unsure: [] };
  }

  const warnsHeld = facts.readersHeldMail === "warn";
  const held = warnsHeld ? heldReaders(facts, now) : [];

  const idle = suspects.filter(
    (reader) => isNamedReader(reader) && leasedAndWaiting(reader, facts, now)
  );

  const stuck = new Set([...idle, ...held.map(({ reader }) => reader)]);

  return {
    held,
    idle,
    stuck: seen.filter((reader) => stuck.has(reader)),
    unsure: (warnsHeld ? seen : suspects)
      .filter(isNamedReader)
      .filter(
        ({ name }) =>
          (warnsHeld && heldUnknown(facts, name)) ||
          !(facts.wakes ?? []).some(
            (item) => item.name === name && item.health !== null
          )
      ),
  };
};

const toldOwners = (
  stuck: readonly ReaderSightingValue[],
  facts: typeof AlarmFacts.Type,
  now: number
) => {
  const owners = new Set(
    stuck.flatMap(({ owner }) => (owner === null ? [] : [owner]))
  );

  if (facts.readersLeasedOnly !== true) {
    return [...owners];
  }

  const silent = new Set(stuck.map(({ name }) => name));

  return [...owners].filter(
    (owner) =>
      !silent.has(owner) &&
      (facts.wakes ?? []).some(
        ({ health, name }) =>
          name === owner &&
          health !== null &&
          health.lease !== null &&
          health.lease.expiresAt > now
      )
  );
};

const rememberReaders = (
  prior: typeof SourceState.Type,
  facts: typeof AlarmFacts.Type,
  now: number
) => {
  const readerHosts = trackReaderHosts(
    prior.readerHosts,
    facts.readers,
    checkReaders(facts, now),
    now
  );

  return {
    ...(facts.heldReaders === undefined
      ? undefined
      : { heldReaders: facts.heldReaders }),
    ...(readerHosts === undefined ? undefined : { readerHosts }),
  };
};

const readerReadings = (
  prior: typeof SourceState.Type,
  facts: typeof AlarmFacts.Type,
  raised: readonly string[],
  now: number
): Record<"readers.crowd" | "readers.stuck", AlarmReadingValue> => {
  if (facts.readers === null) {
    return { "readers.crowd": unknown, "readers.stuck": unknown };
  }

  const check = checkReaders(facts, now);
  const { held, idle, stuck } = check;

  const waited = new Map(held.map((item) => [item.reader, item]));

  const quiet = readersSettled(prior.readerHosts, facts.readers, check)
    ? ok
    : unknown;

  if (stuck.length === 0) {
    return { "readers.crowd": quiet, "readers.stuck": quiet };
  }

  const leasedFault =
    held.length === 0
      ? "hold their mailbox but took no mail for over 5 minutes while mail waits"
      : "hold their mailbox and leave mail waiting there";

  const fault =
    facts.readersLeasedOnly === true
      ? leasedFault
      : "made no lease or consume progress for over 5 minutes";

  if (stuck.length >= READER_CROWD || raised.includes("readers.crowd")) {
    return {
      "readers.crowd": firing("warn", crowdEvidence(stuck, fault, waited)),
      "readers.stuck": unknown,
    };
  }

  return {
    "readers.crowd": quiet,
    "readers.stuck": {
      evidence: `${stuck.length} live Pi readers ${fault}: ${stuck
        .map(
          (reader) =>
            `${reader.name} on ${reader.host} ${reader.state}${reader.lastError === null ? "" : ` (${reader.lastError})`}${reader.lastReason === undefined ? "" : `: ${reader.lastReason}`} ${describeQuiet(reader, waited)}`
        )
        .join("; ")}. ${STUCK_ADVICE}`,
      recipients: toldOwners(stuck, facts, now),
      ...(idle.length === 0 && held.every(({ told }) => told)
        ? { remind: false as const }
        : undefined),
      severity: "warn",
      status: "firing",
    },
  };
};

const maintenance = (
  covers: readonly Cover[]
): Extract<AlarmReadingValue, { readonly status: "maintenance" }> => ({
  evidence: covers.map(maintenanceEvidence).join("; "),
  recipients: [...new Set(covers.flatMap((cover) => cover.recipients))],
  status: "maintenance",
  windows: covers.map((cover) => cover.id),
});

const overrun = (
  evidence: string,
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  instance: string,
  now: number
) => {
  const window = overranWindow(
    facts,
    instance,
    sources.lastUp?.[instance],
    now
  );

  return window === undefined
    ? evidence
    : `${evidence}; ${overrunEvidence(window)}`;
};

export const exposedDownInstances = (
  facts: typeof AlarmFacts.Type,
  now: number
) =>
  (facts.instances ?? []).filter(
    (instance): instance is Extract<typeof instance, { status: "down" }> =>
      instance.status === "down" &&
      coveringWindow(facts, instance.name, now) === undefined
  );

const instanceReading = (
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  now: number
): AlarmReadingValue => {
  const down = (facts.instances ?? []).filter(
    (instance) => instance.status === "down"
  );

  const exposed = exposedDownInstances(facts, now);

  if (down.length === 0) {
    return ok;
  }

  if (exposed.length === 0) {
    return maintenance(
      down.flatMap((instance) => {
        const cover = coveringWindow(facts, instance.name, now);

        return cover === undefined ? [] : [cover];
      })
    );
  }

  const confirmed = exposed.filter(
    (instance) =>
      (sources.instanceDownChecks?.[instance.name] ?? 0) >= INSTANCE_DOWN_CHECKS
  );

  if (confirmed.length === 0) {
    return unknown;
  }

  const pages = confirmed.some(
    (instance) =>
      instance.page === true &&
      (sources.instanceDownChecks?.[instance.name] ?? 0) >= INSTANCE_DOWN_CHECKS
  );

  return firing(
    pages ? "critical" : "warn",
    confirmed
      .map((instance) =>
        overrun(
          `${instance.name}: ${instance.reason}`,
          facts,
          sources,
          instance.name,
          now
        )
      )
      .join("; ")
  );
};

const downReading = (
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  now: number
): AlarmReadingValue => {
  if (!facts.deployKnown || deployWindow(facts, now)) {
    return unknown;
  }

  if (sources.downChecks >= 2) {
    const cover = coveringWindow(facts, MAILBOX_INSTANCE, now);

    return cover === undefined
      ? firing(
          "critical",
          overrun(
            "Mailbox health was not 200 in two consecutive checks",
            facts,
            sources,
            MAILBOX_INSTANCE,
            now
          )
        )
      : maintenance([cover]);
  }

  return facts.health === 200 ? ok : unknown;
};

const restartReading = (
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  now: number
): AlarmReadingValue => {
  if (
    facts.entered === null ||
    !facts.receiptsKnown ||
    deployWindow(facts, now)
  ) {
    return unknown;
  }

  return sources.unexplained.length > 0
    ? firing(
        "warn",
        `${sources.unexplained.length} observed process starts lack an explaining ship receipt or backup run`
      )
    : ok;
};

const digestEvidence = (
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  now: number
) => {
  const failed = facts.failed ?? [];

  const listed =
    failed.length > 0
      ? `Measurements unavailable: ${failed
          .map((name) =>
            name === "digest"
              ? "digest (no readable result from the last 5 hours)"
              : name
          )
          .join(", ")}`
      : "An alarm measurement was unavailable";

  const named = healthOverdue(sources, now)
    ? `${listed}; health unavailable for at least 15 minutes`
    : listed;

  if (facts.digest !== "fail") {
    return named;
  }

  return facts.measurementFailed
    ? `Fleet digest failed; ${named}`
    : "Fleet digest failed";
};

const doctorReading = (
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  now: number
): AlarmReadingValue => {
  if (facts.doctor || facts.doctorFinished === false) {
    return ok;
  }

  const named = (facts.doctorReasons ?? []).join("; ");

  if (
    (sources.doctorMisses ?? 0) < ISSUER_FAILURE_CHECKS ||
    now - (sources.doctorFailureSince ?? now) <= ISSUER_FAILURE_SPAN_MS
  ) {
    return unknown;
  }

  return firing(
    "critical",
    `Configuration doctor failed at least 3 consecutive checks spanning more than 2 minutes: ${named || "no reason reported"}`
  );
};

const doctorUnavailableReading = (
  sources: typeof SourceState.Type,
  now: number
): AlarmReadingValue =>
  sources.doctorUnavailableSince !== undefined &&
  now - sources.doctorUnavailableSince >= DOCTOR_UNAVAILABLE_SPAN_MS
    ? firing(
        "warn",
        `Configuration doctor unavailable for at least 15 minutes; identity not checked: ${sources.doctorUnavailableReason}`
      )
    : ok;

const stopMemoryOf = (
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  now: number
) => {
  const stopped = coveringWindow(facts, MAILBOX_INSTANCE, now);

  const checks =
    facts.stopMemory === null || facts.stopMemory === undefined
      ? []
      : stopMemoryChecks(facts.stopMemory, sources.preStopHistory ?? [], now);

  const memory = checks
    .filter((check) => stopped === undefined || check.kind !== "unavailable")
    .map((check) => check.text);

  return { checks, memory, stopped };
};

const digestReading = (
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  now: number
): AlarmReadingValue => {
  const { checks, memory, stopped } = stopMemoryOf(facts, sources, now);

  const backup = backupCover(facts.backup ?? null);

  const coveredMeasurements =
    facts.measurementFailed &&
    backup !== undefined &&
    backup.start <= now &&
    now <= backup.end;

  const digestFailed =
    facts.digest === "fail" ||
    (countedFailure(facts, sources, now) &&
      !coveredMeasurements &&
      (sources.measurementMisses ?? 0) >= 2);

  if (memory.length > 0 || digestFailed) {
    return firing(
      "warn",
      [
        ...(digestFailed ? [digestEvidence(facts, sources, now)] : []),
        ...memory,
      ].join("; ")
    );
  }

  if (coveredMeasurements) {
    return {
      ...maintenance([backup]),
      evidence: `${maintenanceEvidence(backup)}; ${digestEvidence(facts, sources, now)}`,
    };
  }

  if (stopped !== undefined && checks.length > memory.length) {
    return maintenance([stopped]);
  }

  if (facts.measurementFailed) {
    return unknown;
  }

  return ok;
};

const trackStopMemory = (
  prior: typeof SourceState.Type,
  facts: typeof AlarmFacts.Type,
  now: number
) => {
  const preStopHistory = rememberStopMemory(
    prior.preStopHistory ?? [],
    facts.stopMemory?.preStopHistory ?? [],
    now
  );

  return preStopHistory.length === 0 ? undefined : { preStopHistory };
};

const freezeMisses = (
  counted: typeof SourceState.Type,
  prior: typeof SourceState.Type
): typeof SourceState.Type => {
  const { measurementMisses: _counted, ...rest } = counted;

  return prior.measurementMisses === undefined
    ? rest
    : { ...rest, measurementMisses: prior.measurementMisses };
};

const uplinkCandidates = (
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  observed: typeof Readings.Type,
  now: number
) => {
  const drill = observed["backup.restore-drill"];

  const digest = observed["digest.fail"];

  const measurementsOnly =
    facts.measurementFailed &&
    facts.digest !== "fail" &&
    stopMemoryOf(facts, sources, now).memory.length === 0 &&
    (digest.status === "firing" || digest.status === "unknown");

  return {
    ...(facts.restoreDrill === "unavailable" && drill.status === "firing"
      ? { "backup.restore-drill": drill.evidence }
      : undefined),
    ...(measurementsOnly
      ? { "digest.fail": digestEvidence(facts, sources, now) }
      : undefined),
  };
};

const settleUplink = (
  prior: typeof SourceState.Type,
  facts: typeof AlarmFacts.Type,
  sources: typeof SourceState.Type,
  observed: typeof Readings.Type,
  raised: readonly string[],
  now: number
) => {
  const uplink = holdUplink(
    prior.uplinkLoss,
    facts.uplink,
    uplinkCandidates(facts, sources, observed, now),
    raised,
    now
  );

  const settled =
    facts.measurementFailed && uplinkHolds(prior.uplinkLoss, facts.uplink, now)
      ? freezeMisses(sources, prior)
      : sources;

  return {
    readings: { ...observed, ...uplink.readings },
    tracked:
      uplink.loss === undefined
        ? settled
        : { ...settled, uplinkLoss: uplink.loss },
  };
};

export const observeAlarms = (
  prior: typeof SourceState.Type,
  facts: typeof AlarmFacts.Type,
  now: number,
  raised: readonly string[] = []
) => {
  const clientHolds = trackClientHolds(prior.clientHolds, facts.clientVersions);

  const frontDeskRelay = trackRelay(
    prior.frontDeskRelay,
    facts.frontDeskRelay,
    now
  );

  const sources = {
    ...trackSources(prior, facts, now),
    ...trackStopMemory(prior, facts, now),
    ...(clientHolds === undefined ? undefined : { clientHolds }),
    ...(frontDeskRelay === undefined ? undefined : { frontDeskRelay }),
    ...rememberReaders(prior, facts, now),
    wakeTargets: forgetGoneTargets(
      rememberMailTargets(prior.wakeTargets ?? [], facts.wakes),
      facts
    ),
  };

  const disabled = facts.alarmSources;

  const observed: typeof Readings.Type = {
    "alarm.unwatched": unknown,
    "backup.restore-drill": restoreDrillReading(facts.restoreDrill, now),
    "backup.run": facts.backupRun ?? unknown,
    "backup.sessions-index": sessionsBackupReading(facts.sessionsBackup, now),
    "cache.rewrites": cacheReading(facts.cacheBreaches, now),
    "celld.down": downReading(facts, sources, now),
    "celld.restarted": restartReading(facts, sources, now),
    "client.drift": clientDriftReading(facts.clientVersions, clientHolds, now),
    "digest.fail": digestReading(facts, sources, now),
    "doctor.unavailable":
      disabled?.doctor === "off" ? off : doctorUnavailableReading(sources, now),
    "filer.slots": slotReading(facts),
    "instance.down": instanceReading(facts, sources, now),
    "issuer.broken":
      disabled?.doctor === "off" ? off : doctorReading(facts, sources, now),
    ...readerReadings(prior, facts, raised, now),
    "recall.flowing-canary": recallCanaryReading(facts.recallCanary),
    "relay.front-desk": relayReading(facts.frontDeskRelay, frontDeskRelay, now),
    "ship.churn":
      disabled?.receipts === "off" ? off : shipChurnReading(facts, now),
    "ship.failed": disabled?.receipts === "off" ? off : shipReading(facts),
    "wake.unacked": ok,
    ...feedReadings(facts.mailboxFeed, now),
    ...hostedReadings(facts.hosted),
    ...mailReadings(facts, now),
  };

  const { readings, tracked } = settleUplink(
    prior,
    facts,
    sources,
    observed,
    raised,
    now
  );

  const cover = backupCover(facts.backup ?? null);

  const digest = observed["digest.fail"];

  const measurementMaintenance =
    facts.measurementFailed &&
    digest.status === "maintenance" &&
    cover !== undefined
      ? { at: now, evidence: digest.evidence, until: cover.end }
      : null;

  if (
    measurementMaintenance === null &&
    prior.measurementMaintenance === undefined
  ) {
    return { readings, sources: tracked };
  }

  return { readings, sources: { ...tracked, measurementMaintenance } };
};
