import {
  Clock,
  DateTime,
  Duration,
  Effect,
  Option,
  Result,
  Schema,
} from "effect";
import { HttpClient } from "effect/http";

import { HostError } from "../../packages/alchemy-nest/src/host-shell.ts";
import type { Interface } from "../../packages/alchemy-nest/src/host-shell.ts";
import { declaredListeners } from "../../packages/alchemy-nest/src/listener-contract.ts";
import { foreignReport } from "../../packages/alchemy-nest/src/listener-report.ts";
import {
  classifyListeners,
  readListeners,
} from "../../packages/alchemy-nest/src/listeners.ts";
import { AlarmSourcesOff } from "./alarm-config.ts";
import { BACKUP_OWNER, backupCover } from "./alarm-maintenance.ts";
import {
  backupRunHours,
  BUDGET_WARNING,
  precopyAlarmSeconds,
  precopyLimit,
  precopyMaxLimit,
} from "./backup-limits.ts";
import {
  backupFailurePhase,
  backupRunning,
  backupRunReading,
} from "./backup-run.ts";
import { nodeService, storeService } from "./backup.ts";
import { healthScript } from "./health-script.ts";
import { mirrorHealth } from "./mirror-health.ts";
import { restoreDrillCovers } from "./restore-drill-units.ts";
import {
  BACKUP_NIGHTS_FLOOR,
  backupNeed,
  backupNights,
  BackupSize,
  keepSamples,
  keepSizes,
  RunwaySample,
  SLOT_DAYS_FLOOR,
  slotDays,
  timeNights,
} from "./runway.ts";
import type { BackupNights, Point, SlotDays } from "./runway.ts";
import {
  readStopMemoryJournal,
  rememberStopMemory,
  StopMemory,
  stopMemoryChecks,
} from "./stop-memory.ts";

export const backupService = "rat-king-mailbox-backup.service";

export const backupTimer = "rat-king-mailbox-backup.timer";

export const retentionService = "rat-king-storage-retention.service";

export const freshBackupHours = 36;

export const stopMsLimit = 75_000;

export const freeSlotFloor = 0.25;

export const objectSpikeFactor = 3;

const gib = (bytes: number) => `${(bytes / 1_073_741_824).toFixed(2)} GiB`;

export const growthWindow = Duration.hours(24);

export const growthKeep = Duration.hours(26);

export const growthSlot = Duration.minutes(10);

export const growthHistoryLimit = 160;

const signed = (value: number, text: string) => (value < 0 ? text : `+${text}`);

export const defaultGrowthLimits = {
  bytes: 10_000_000_000,
  volumes: 150,
} as const;

export interface GrowthLimits {
  readonly bytes: number;
  readonly volumes: number;
}

export const restartWindowWithoutPrevious = Duration.hours(1);

export const plannedBackupStartGrace = Duration.minutes(2);

export const remoteCommandLimit = Duration.seconds(20);

export const filesystemFloors = { fail: 0.05, warn: 0.15 };

export const staleSizesHours = 48;

export const dataSizesFile = ".config/rat-king/data-sizes.json";

const MeasuredSizes = Schema.Struct({
  celld: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  measuredAt: Schema.Finite,
  seaweedfs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export const probeLimit = Duration.seconds(30);

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Instant = Schema.DateTimeUtcFromString;

const memoryDecimal = /^(?:0|[1-9][0-9]{0,19})$/u;

const LargeMemoryMax = Schema.String.check(
  Schema.isPattern(memoryDecimal),
  Schema.makeFilter(
    (value) =>
      memoryDecimal.exec(value)?.[0] === value &&
      BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)
  )
);

export const MemoryMax = Schema.Union([
  Count.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  Schema.Literal("infinity"),
  LargeMemoryMax,
]);

export const UnitState = Schema.Struct({
  activeEnterTimestamp: Schema.NullOr(Instant),
  activeState: Schema.String,
  mainPidPresent: Schema.optionalKey(Schema.Boolean),
  memoryMax: Schema.optionalKey(MemoryMax),
  nRestarts: Count,
});

export const ObjectSample = Schema.Struct({
  at: Instant,
  bytes: Count,
  volumes: Count,
});

const Run = Schema.Struct({
  endedAt: Schema.NullOr(Instant),
  result: Schema.String,
  startedAt: Schema.NullOr(Instant),
});

export const Facts = Schema.Struct({
  backup: Schema.Struct({
    lastRun: Schema.NullOr(
      Schema.Struct({
        ...Run.fields,
        failurePhase: Schema.optionalKey(Schema.String),
        memoryPeak: Schema.NullOr(Count),
        precopyCapacity: Schema.optionalKey(Schema.Boolean),
        precopyMs: Schema.optionalKey(Count),
        publishPauses: Schema.optionalKey(Count),
        publishTimedOut: Schema.optionalKey(Schema.Boolean),
        publishWaitMs: Schema.optionalKey(Count),
        retentionRefused: Schema.optionalKey(Schema.Boolean),
        size: Schema.optionalKey(
          Schema.Struct({ bytes: Count, entries: Count })
        ),
        snapshotCapacity: Schema.optionalKey(Schema.Boolean),
        stopMs: Schema.NullOr(Count),
        syncFallback: Schema.optionalKey(Schema.Boolean),
      })
    ),
    newest: Schema.NullOr(
      Schema.Struct({
        ageHours: Schema.Finite,
        archiveBytes: Count,
        format: Schema.Int,
        name: Schema.String,
      })
    ),
    nextRun: Schema.NullOr(Instant),
    restoreDrill: Schema.optionalKey(Schema.Boolean),
    sizes: Schema.optionalKey(Schema.Array(BackupSize)),
    splitDisks: Schema.optionalKey(Schema.Boolean),
  }),
  health: Schema.Struct({
    latencyMs: Schema.NullOr(Count),
    status: Schema.NullOr(Schema.Int),
  }),
  listeners: Schema.NullOr(
    Schema.Struct({
      count: Count,
      expected: Count,
      foreign: Schema.optionalKey(Schema.Array(Schema.String)),
    })
  ),
  mirrorLagSeconds: Schema.optionalKey(Count),
  objectHistory: Schema.optionalKey(Schema.Array(ObjectSample)),
  observedAt: Instant,
  retention: Schema.NullOr(Run),
  runway: Schema.optionalKey(Schema.Array(RunwaySample)),
  services: Schema.Struct({
    celld: Schema.NullOr(UnitState),
    seaweedfs: Schema.NullOr(UnitState),
  }),
  stopMemory: Schema.optionalKey(Schema.NullOr(StopMemory)),
  storage: Schema.Struct({
    dirSizes: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          ageHours: Schema.Finite,
          celld: Count,
          seaweedfs: Count,
        })
      )
    ),
    filesystem: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          availableBytes: Schema.Int,
          inodesFree: Schema.NullOr(Count),
          inodesTotal: Schema.NullOr(Count),
          inodesUsed: Schema.NullOr(Count),
          sizeBytes: Count,
          usedBytes: Count,
        })
      )
    ),
    objects: Schema.NullOr(
      Schema.Struct({
        bytes: Count,
        collection: Schema.String,
        deleteCount: Count,
        fileCount: Count,
        volumes: Count,
      })
    ),
    slots: Schema.NullOr(
      Schema.Struct({ alarm: Schema.Boolean, free: Count, max: Count })
    ),
  }),
  unavailable: Schema.Record(Schema.String, Schema.String),
});

export type HealthFacts = typeof Facts.Type;

export const Status = Schema.Literals(["ok", "warn", "fail"]);

export const Digest = Schema.Struct({
  ...Facts.fields,
  backupRunOnly: Schema.optionalKey(Schema.Boolean),
  reasons: Schema.Array(Schema.String),
  status: Status,
});

export type HealthDigest = typeof Digest.Type;

export const DigestJson = Schema.fromJsonString(Digest);

export const HealthOutputJson = Schema.fromJsonString(
  Digest.mapFields((fields) => ({
    ...fields,
    alarmSources: Schema.optionalKey(AlarmSourcesOff),
  }))
);

interface Findings {
  readonly failures: readonly string[];
  readonly maintenance?: readonly string[];
  readonly warnings: readonly string[];
}

const planned = (finding: string) =>
  `maintenance by ${BACKUP_OWNER}: ${finding}`;

const millis = (instant: DateTime.Utc | null) =>
  instant === null ? undefined : DateTime.toEpochMillis(instant);

const backupStopping = (facts: HealthFacts, graceMs = 0) => {
  const run = facts.backup.lastRun;
  const start = millis(run?.startedAt ?? null);
  const end = millis(run?.endedAt ?? null);
  const at = DateTime.toEpochMillis(facts.observedAt);

  const cover =
    start === undefined
      ? undefined
      : backupCover({
          end: end === undefined || end < start ? null : end,
          start,
        });

  return cover !== undefined && cover.start <= at && at <= cover.end + graceMs;
};

const insideBackupRun = (enteredAt: number, facts: HealthFacts) => {
  const run = facts.backup.lastRun;
  const began = millis(run?.startedAt ?? null);

  if (began === undefined) {
    return false;
  }

  const ended =
    millis(run?.endedAt ?? null) ?? DateTime.toEpochMillis(facts.observedAt);

  return (
    enteredAt >= began &&
    enteredAt <= ended + Duration.toMillis(plannedBackupStartGrace)
  );
};

const serviceFindings = (
  facts: HealthFacts,
  since: number,
  stopping: boolean
): Findings => {
  const failures: string[] = [];
  const maintenance: string[] = [];
  const warnings: string[] = [];

  for (const [name, unit] of Object.entries(facts.services)) {
    if (unit === null) {
      continue;
    }

    if (unit.activeState !== "active") {
      (stopping ? maintenance : failures).push(`${name} ${unit.activeState}`);
    }

    const enteredAt = millis(unit.activeEnterTimestamp);

    if (unit.nRestarts > 0) {
      warnings.push(`${name} restarted ${unit.nRestarts} times`);
    } else if (
      enteredAt !== undefined &&
      enteredAt > since &&
      !insideBackupRun(enteredAt, facts)
    ) {
      warnings.push(`${name} started since the last digest`);
    }
  }

  return { failures, maintenance, warnings };
};

const sampleOf = (
  at: DateTime.Utc,
  objects: HealthFacts["storage"]["objects"]
): (typeof ObjectSample.Type)[] =>
  objects === null
    ? []
    : [{ at, bytes: objects.bytes, volumes: objects.volumes }];

const millisOf = (sample: typeof ObjectSample.Type) =>
  DateTime.toEpochMillis(sample.at);

const newestPerSlot = (
  samples: readonly (typeof ObjectSample.Type)[],
  slot: number
) => {
  const kept: (typeof ObjectSample.Type)[] = [];

  for (const sample of samples) {
    const last = kept.at(-1);

    if (
      last !== undefined &&
      Math.floor(millisOf(last) / slot) === Math.floor(millisOf(sample) / slot)
    ) {
      kept[kept.length - 1] = sample;
    } else {
      kept.push(sample);
    }
  }

  return kept;
};

export const withObjectHistory = (
  facts: HealthFacts,
  previous: HealthDigest | undefined
): HealthFacts => {
  const now = DateTime.toEpochMillis(facts.observedAt);
  const cutoff = now - Duration.toMillis(growthWindow);
  const keepFrom = now - Duration.toMillis(growthKeep);
  const current = sampleOf(facts.observedAt, facts.storage.objects);

  const prior = (
    previous === undefined
      ? []
      : (previous.objectHistory ??
        sampleOf(previous.observedAt, previous.storage.objects))
  ).toSorted((a, b) => millisOf(a) - millisOf(b));

  const past = [
    ...prior.filter((sample) =>
      current.length === 0 ? millisOf(sample) <= now : millisOf(sample) < now
    ),
    ...current,
  ];

  const baseline = past.findLast((sample) => millisOf(sample) <= cutoff);

  const recent = newestPerSlot(
    past.filter((sample) => millisOf(sample) > keepFrom),
    Duration.toMillis(growthSlot)
  );

  const kept = [
    ...(baseline === undefined || recent.includes(baseline) ? [] : [baseline]),
    ...recent,
  ].toSorted((a, b) => millisOf(a) - millisOf(b));

  const pinned = (sample: typeof ObjectSample.Type) =>
    sample === baseline || current.includes(sample);

  let excess = kept.length - growthHistoryLimit;

  const bounded = kept.filter((sample) => {
    if (excess > 0 && !pinned(sample)) {
      excess -= 1;

      return false;
    }

    return true;
  });

  const future = prior.filter((sample) => millisOf(sample) > now);
  const room = Math.max(0, growthHistoryLimit - bounded.length);

  return {
    ...facts,
    objectHistory: [
      ...bounded,
      ...future.slice(future.length - Math.min(future.length, room)),
    ],
  };
};

export type ObjectGrowth =
  | { readonly kind: "unknown"; readonly reason: string }
  | {
      readonly bytes: number;
      readonly hours: number;
      readonly kind: "measured";
      readonly volumes: number;
    };

const hoursBetween = (from: number, to: number) => (to - from) / 3_600_000;

export const objectGrowth = (facts: HealthFacts): ObjectGrowth => {
  const { objects } = facts.storage;
  const now = DateTime.toEpochMillis(facts.observedAt);

  if (objects === null) {
    return { kind: "unknown", reason: "no current objects reading" };
  }

  const earlier = (facts.objectHistory ?? []).filter(
    (sample) => millisOf(sample) < now
  );

  const from = now - Duration.toMillis(growthWindow);
  const baseline = earlier.findLast((sample) => millisOf(sample) <= from);

  if (baseline === undefined) {
    const [oldest] = earlier;

    return {
      kind: "unknown",
      reason:
        oldest === undefined
          ? "no earlier reading"
          : `readings cover only ${hoursBetween(millisOf(oldest), now).toFixed(1)} h`,
    };
  }

  return {
    bytes: objects.bytes - baseline.bytes,
    hours: hoursBetween(millisOf(baseline), now),
    kind: "measured",
    volumes: objects.volumes - baseline.volumes,
  };
};

const runwaySample = (facts: HealthFacts): typeof RunwaySample.Type => {
  const { filesystem, slots } = facts.storage;
  const { lastRun } = facts.backup;

  const cleanedUp =
    !backupRunning(facts) &&
    facts.backup.restoreDrill !== true &&
    lastRun?.result === "success" &&
    lastRun.endedAt !== null;

  const free = filesystem?.availableBytes;

  return {
    at: facts.observedAt,
    dataFree: cleanedUp && free !== undefined ? Math.max(0, free) : null,
    slotsUsed: slots === null ? null : Math.max(0, slots.max - slots.free),
  };
};

const runTime = ({ endedAt, result, startedAt }: typeof Run.Type) => {
  const ended = millis(endedAt);
  const started = millis(startedAt);

  return result === "success" &&
    ended !== undefined &&
    started !== undefined &&
    ended > started
    ? { runMs: ended - started }
    : {};
};

export const withRunway = (
  facts: HealthFacts,
  previous: HealthDigest | undefined
): HealthFacts => {
  const { lastRun } = facts.backup;

  const latest =
    lastRun?.size === undefined || lastRun.startedAt === null
      ? undefined
      : {
          ...lastRun.size,
          at: lastRun.startedAt,
          ...(lastRun.precopyMs === undefined
            ? undefined
            : { copyMs: lastRun.precopyMs }),
          ...runTime(lastRun),
        };

  return {
    ...facts,
    backup: {
      ...facts.backup,
      sizes: keepSizes(previous?.backup.sizes ?? [], latest),
    },
    runway: keepSamples(
      [...(previous?.runway ?? []), runwaySample(facts)],
      ({ at }) => DateTime.toEpochMillis(at),
      DateTime.toEpochMillis(facts.observedAt)
    ),
  };
};

const pointsOf = (
  samples: readonly (typeof RunwaySample.Type)[],
  key: "dataFree" | "slotsUsed"
) =>
  samples.flatMap((sample): Point[] => {
    const value = sample[key];

    return value === null
      ? []
      : [{ at: DateTime.toEpochMillis(sample.at), value }];
  });

export const slotRunway = (facts: HealthFacts): SlotDays | undefined => {
  const { slots } = facts.storage;

  return slots === null || facts.runway === undefined
    ? undefined
    : slotDays(pointsOf(facts.runway, "slotsUsed"), slots.free);
};

const nextBackupStart = (facts: HealthFacts, now: number) => {
  const next = millis(facts.backup.nextRun);

  if (next !== undefined && next > now) {
    return next;
  }

  const started = millis(facts.backup.lastRun?.startedAt ?? null);
  const day = Duration.toMillis(Duration.hours(24));

  return started === undefined
    ? undefined
    : started + Math.max(1, Math.ceil((now - started) / day)) * day;
};

type BackupLimit = "copy" | "room" | "run";

export type BackupLimits = Readonly<Record<BackupLimit, BackupNights>>;

const limitTexts = {
  copy: {
    name: "copy time",
    warning: (nights: number) =>
      `backup copy stays under its ${Duration.toMinutes(precopyMaxLimit)} minutes for ${nights} more nights`,
  },
  room: {
    name: "room",
    warning: (nights: number) => `backup has room for ${nights} more nights`,
  },
  run: {
    name: "whole run",
    warning: (nights: number) =>
      `backup stays under its ${backupRunHours} hours for ${nights} more nights`,
  },
};

const limitOrder = ["room", "copy", "run"] as const;

export const backupRunway = (facts: HealthFacts): BackupLimits | undefined => {
  const { sizes, splitDisks } = facts.backup;
  const { runway } = facts;

  if (runway === undefined || sizes === undefined) {
    return undefined;
  }

  const now = DateTime.toEpochMillis(facts.observedAt);
  const nextStart = nextBackupStart(facts, now);

  if (nextStart === undefined) {
    const unknown = { kind: "unknown", reason: "no next backup time" } as const;

    return { copy: unknown, room: unknown, run: unknown };
  }

  const timed = (key: "copyMs" | "runMs") =>
    sizes.map((size) => ({
      at: DateTime.toEpochMillis(size.at),
      ms: size[key],
      value: size.bytes,
    }));

  return {
    copy: timeNights({
      limitMs: (bytes) => precopyAlarmSeconds(precopyLimit(bytes)) * 1000,
      nextStart,
      runs: timed("copyMs"),
    }),
    room: backupNights({
      free: pointsOf(runway, "dataFree"),
      needs: sizes.map((size) => ({
        at: DateTime.toEpochMillis(size.at),
        value: backupNeed(size, splitDisks === true),
      })),
      nextStart,
      now,
    }),
    run: timeNights({
      limitMs: () => Duration.toMillis(Duration.hours(backupRunHours)),
      nextStart,
      runs: timed("runMs"),
    }),
  };
};

const firstLimit = (left: BackupLimits) =>
  limitOrder
    .flatMap((limit) => {
      const nights = left[limit];

      return nights.kind === "measured"
        ? [{ limit, nights: nights.nights }]
        : [];
    })
    .toSorted((one, other) => one.nights - other.nights)
    .at(0);

const slotFindings = (left: SlotDays | undefined) => {
  if (left === undefined) {
    return [];
  }

  if (left.kind === "unknown") {
    return [`volume slot days unknown: ${left.reason}`];
  }

  return left.days < SLOT_DAYS_FLOOR
    ? [
        `volume slots last ${left.days.toFixed(1)} days at ${left.perDay.toFixed(0)} a day (limit ${SLOT_DAYS_FLOOR} days)`,
      ]
    : [];
};

const nightFindings = (left: BackupLimits | undefined) => {
  if (left === undefined) {
    return [];
  }

  const first = firstLimit(left);

  return [
    ...limitOrder.flatMap((limit) => {
      const nights = left[limit];

      return nights.kind === "unknown"
        ? [
            `backup nights unknown (${limitTexts[limit].name}): ${nights.reason}`,
          ]
        : [];
    }),
    ...(first === undefined || first.nights >= BACKUP_NIGHTS_FLOOR
      ? []
      : [
          `${limitTexts[first.limit].warning(first.nights)} (limit ${BACKUP_NIGHTS_FLOOR})`,
        ]),
  ];
};

const growthFindings = (facts: HealthFacts, limits: GrowthLimits): string[] => {
  const growth = objectGrowth(facts);
  const collection = facts.storage.objects?.collection ?? "objects";

  if (
    facts.storage.objects === null &&
    "storage.objects" in facts.unavailable
  ) {
    return [];
  }

  if (growth.kind === "unknown") {
    return [`${collection} 24 h growth unknown: ${growth.reason}`];
  }

  const span = `${growth.hours.toFixed(1)} h`;

  return [
    ...(growth.volumes > limits.volumes
      ? [
          `${collection} volumes +${growth.volumes} in ${span} (limit ${limits.volumes}/24 h)`,
        ]
      : []),
    ...(growth.bytes > limits.bytes
      ? [
          `${collection} bytes +${gib(growth.bytes)} in ${span} (limit ${gib(limits.bytes)}/24 h)`,
        ]
      : []),
  ];
};

const dataFindings = (facts: HealthFacts) => {
  const failures: string[] = [];
  const warnings: string[] = [];
  const { dirSizes, filesystem } = facts.storage;

  const judge = (label: string, free: number, total: number) => {
    if (total <= 0) {
      return;
    }

    const share = free / total;
    const text = `data filesystem ${(share * 100).toFixed(1)}% ${label} free`;

    if (share < filesystemFloors.fail) {
      failures.push(text);
    } else if (share < filesystemFloors.warn) {
      warnings.push(text);
    }
  };

  if (filesystem !== undefined && filesystem !== null) {
    judge("space", filesystem.availableBytes, filesystem.sizeBytes);

    if (filesystem.inodesFree !== null && filesystem.inodesTotal !== null) {
      judge("inodes", filesystem.inodesFree, filesystem.inodesTotal);
    }
  }

  if (
    dirSizes !== undefined &&
    dirSizes !== null &&
    dirSizes.ageHours > staleSizesHours
  ) {
    warnings.push(`directory sizes ${dirSizes.ageHours.toFixed(1)}h old`);
  }

  return { failures, warnings };
};

const storageFindings = (
  facts: HealthFacts,
  previous: HealthDigest | undefined,
  limits: GrowthLimits
): Findings => {
  const failures: string[] = [];
  const warnings: string[] = [];
  const { listeners } = facts;
  const { slots } = facts.storage;

  if (listeners !== null && listeners.count !== listeners.expected) {
    failures.push(`listeners ${listeners.count}/${listeners.expected}`);
  }

  warnings.push(...(listeners?.foreign ?? []));

  if (slots?.alarm === true) {
    failures.push("storage alarm");
  }

  if (slots !== null && slots.free < slots.max * freeSlotFloor) {
    warnings.push(`free volume slots ${slots.free}/${slots.max}`);
  }

  const data = dataFindings(facts);
  failures.push(...data.failures);
  warnings.push(...data.warnings);

  const before = previous?.storage.objects?.fileCount ?? 0;
  const now = facts.storage.objects?.fileCount;

  if (now !== undefined && before > 0 && now > before * objectSpikeFactor) {
    warnings.push(`objects ${before} -> ${now}`);
  }

  warnings.push(
    ...growthFindings(facts, limits),
    ...slotFindings(slotRunway(facts)),
    ...nightFindings(backupRunway(facts))
  );

  return { failures, warnings };
};

const backupFindings = (facts: HealthFacts): Findings => {
  const failures: string[] = [];
  const warnings: string[] = [];
  const { lastRun } = facts.backup;
  const maintenance: string[] = [];

  const mirror = backupStopping(facts, Duration.toMillis(Duration.minutes(5)))
    ? maintenance
    : failures;

  if ("backup.mirror" in facts.unavailable) {
    mirror.push("cells mirror unavailable");
  } else if (
    facts.mirrorLagSeconds !== undefined &&
    facts.mirrorLagSeconds > 300
  ) {
    mirror.push(`cells mirror cursor ${facts.mirrorLagSeconds}s behind`);
  }

  if (lastRun === null) {
    return { failures, maintenance, warnings };
  }

  if (lastRun.precopyCapacity === true) {
    warnings.push(
      `backup copy used >${BUDGET_WARNING * 100}% of its time limit`
    );
  }

  if (lastRun.syncFallback === true) {
    warnings.push(
      "backup used a host-wide sync; inspect BACKUP_SYNC_FALLBACK in the backup journal"
    );
  }

  if (lastRun.snapshotCapacity === true) {
    warnings.push("backup snapshot used >75% of its stop budget");
  }

  if (lastRun.retentionRefused === true) {
    warnings.push("backup retention refused");
  }

  if (lastRun.stopMs !== null && lastRun.stopMs > stopMsLimit) {
    warnings.push(`backup stop ${lastRun.stopMs} ms`);
  }

  return { failures, maintenance, warnings };
};

const statusOf = (findings: Findings): typeof Status.Type => {
  if (findings.failures.length > 0) {
    return "fail";
  }

  if (findings.warnings.length > 0) {
    return "warn";
  }

  return "ok";
};

export const assess = (
  facts: HealthFacts,
  previous?: HealthDigest,
  limits: GrowthLimits = defaultGrowthLimits
) => {
  const since =
    millis(previous?.observedAt ?? null) ??
    DateTime.toEpochMillis(facts.observedAt) -
      Duration.toMillis(restartWindowWithoutPrevious);

  const stopping = backupStopping(facts);

  const health =
    facts.health.status === 200
      ? []
      : [`health ${facts.health.status ?? "unreachable"}`];

  const memory =
    facts.stopMemory === null || facts.stopMemory === undefined
      ? []
      : stopMemoryChecks(
          facts.stopMemory,
          facts.stopMemory.preStopHistory ?? [],
          DateTime.toEpochMillis(facts.observedAt)
        );

  const plannedMemory = (check: { readonly kind: string }) =>
    stopping && check.kind === "unavailable";

  const findings: Findings[] = [
    stopping
      ? { failures: [], maintenance: health, warnings: [] }
      : { failures: health, warnings: [] },
    serviceFindings(facts, since, stopping),
    storageFindings(facts, previous, limits),
    backupFindings(facts),
    {
      failures: [],
      maintenance: memory.filter(plannedMemory).map((check) => check.text),
      warnings: memory
        .filter((check) => !plannedMemory(check))
        .map((check) => check.text),
    },
    {
      failures: [],
      warnings: Object.entries(facts.unavailable)
        .filter(([field]) => field !== "backup.mirror")
        .map(([field, reason]) => `${field} unavailable: ${reason}`),
    },
  ];

  const total = {
    failures: findings.flatMap((entry) => entry.failures),
    maintenance: findings.flatMap((entry) => entry.maintenance ?? []),
    warnings: findings.flatMap((entry) => entry.warnings),
  };

  const run = backupRunReading(facts);
  const { newest } = facts.backup;
  const stale = newest !== null && newest.ageHours > freshBackupHours;

  const backupRunOnly =
    total.failures.length === 0 &&
    (run.status === "firing" || (stale && backupRunning(facts)));

  if (run.status === "firing") {
    total.failures.push(run.evidence);
  }

  if (newest === null && !("backup.newest" in facts.unavailable)) {
    total.failures.push("no complete backup");
  }

  if (stale) {
    total.failures.push(`newest backup ${newest.ageHours.toFixed(1)} h old`);
  }

  const assessment = {
    reasons: [
      ...total.failures,
      ...total.warnings,
      ...total.maintenance.map(planned),
    ],
    status: statusOf(total),
  };

  return backupRunOnly ? { ...assessment, backupRunOnly: true } : assessment;
};

export const digestFrom = (
  collected: HealthFacts,
  previous?: HealthDigest,
  limits: GrowthLimits = defaultGrowthLimits
): HealthDigest => {
  const facts = withRunway(withObjectHistory(collected, previous), previous);

  return { ...facts, ...assess(facts, previous, limits) };
};

const sinceDigest = (count: number, previous: number) =>
  count < previous ? count : count - previous;

export const doctorUnavailableSummary = (
  count: number,
  previous: number,
  lastReason: string | undefined
): readonly string[] => {
  const delta = sinceDigest(count, previous);

  return delta > 0
    ? [
        `Configuration doctor unavailable: ${delta} readings since previous digest; last reason: ${lastReason ?? "no reason reported"}`,
      ]
    : [];
};

export const healthUnavailableSummary = (
  count: number,
  previous: number
): readonly string[] => {
  const delta = sinceDigest(count, previous);

  return delta > 0
    ? [
        `Health measurement unavailable: ${delta} readings since previous digest`,
      ]
    : [];
};

const growthSummary = (digest: HealthDigest) => {
  const growth = objectGrowth(digest);

  return growth.kind === "unknown"
    ? []
    : [
        `growth ${growth.hours.toFixed(1)}h ${signed(growth.volumes, String(growth.volumes))} volumes ${signed(growth.bytes, gib(growth.bytes))}`,
      ];
};

const runwaySummary = (digest: HealthDigest) => {
  const slots = slotRunway(digest);
  const limits = backupRunway(digest);
  const nights = limits === undefined ? undefined : firstLimit(limits);

  return [
    ...(slots?.kind === "measured" && Number.isFinite(slots.days)
      ? [`slots last ${slots.days.toFixed(1)} days`]
      : []),
    ...(nights === undefined
      ? []
      : [
          `backup fits ${nights.nights} nights (${limitTexts[nights.limit].name})`,
        ]),
  ];
};

export const summarize = (digest: HealthDigest) =>
  [
    `health ${digest.status}`,
    `celld ${digest.services.celld?.activeState ?? "?"}`,
    `seaweedfs ${digest.services.seaweedfs?.activeState ?? "?"}`,
    `http ${digest.health.status ?? "-"} ${digest.health.latencyMs ?? "-"}ms`,
    `listeners ${digest.listeners?.count ?? "?"}/${digest.listeners?.expected ?? "?"}`,
    `slots ${digest.storage.slots?.free ?? "?"}/${digest.storage.slots?.max ?? "?"}`,
    digest.storage.objects === null
      ? "objects ?"
      : `objects ${digest.storage.objects.fileCount} (${gib(digest.storage.objects.bytes)})`,
    ...growthSummary(digest),
    ...runwaySummary(digest),
    `backup ${digest.backup.newest === null ? "none" : `${digest.backup.newest.ageHours.toFixed(1)}h`}`,
    `stop ${digest.backup.lastRun?.stopMs ?? "?"}ms`,
    ...(digest.reasons.length > 0 ? [`(${digest.reasons.join("; ")})`] : []),
  ].join(" · ");

export const parseShow = (text: string) =>
  new Map(
    text
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const at = line.indexOf("=");

        return [line.slice(0, at), line.slice(at + 1).trim()] as const;
      })
  );

export const unixInstant = (value: string | undefined) => {
  const match = /^@(?<seconds>\d+)(?:\.(?<fraction>\d+))?$/u.exec(value ?? "");

  return match?.groups?.seconds === undefined
    ? null
    : DateTime.makeUnsafe(Number(match.groups.seconds) * 1000);
};

const count = (value: string | undefined) =>
  /^\d+$/u.test(value ?? "") ? Number(value) : null;

const signedCount = (value: string | undefined) =>
  /^-?\d+$/u.test(value ?? "") ? Number(value) : null;

interface DfReading {
  readonly availableBytes: number;
  readonly inodesFree: number | null;
  readonly inodesTotal: number | null;
  readonly inodesUsed: number | null;
  readonly sizeBytes: number;
  readonly usedBytes: number;
}

const parseDf = (text: string): DfReading | null => {
  const lines = text.trim().split("\n");
  const [header = "", row = ""] = lines.length === 2 ? lines : [];
  const fields = row.trim().split(/\s+/u);
  const sizeBytes = count(fields[0]);
  const usedBytes = count(fields[1]);
  const availableBytes = signedCount(fields[2]);

  if (
    fields.length !== 6 ||
    !/\p{L}/u.test(header) ||
    sizeBytes === null ||
    usedBytes === null ||
    availableBytes === null
  ) {
    return null;
  }

  const space = { availableBytes, sizeBytes, usedBytes };

  if (fields.slice(3).every((column) => column === "-")) {
    return { ...space, inodesFree: null, inodesTotal: null, inodesUsed: null };
  }

  const [total, used, free] = fields.slice(3).map(count);

  return total === null ||
    total === undefined ||
    used === null ||
    used === undefined ||
    free === null ||
    free === undefined
    ? null
    : { ...space, inodesFree: free, inodesTotal: total, inodesUsed: used };
};

interface ServiceLimits {
  mainPidPresent?: boolean;
  memoryMax?: typeof MemoryMax.Type;
}

export const serviceLimits = (
  props: ReadonlyMap<string, string>
): ServiceLimits => {
  const result: ServiceLimits = {};

  const pid = count(props.get("MainPID"));
  const memory = props.get("MemoryMax");

  const limit =
    memory === "infinity" || Schema.is(LargeMemoryMax)(memory)
      ? memory
      : count(memory);

  if (pid !== null && Number.isSafeInteger(pid)) {
    result.mainPidPresent = pid > 0;
  }

  if (limit !== null && Schema.is(MemoryMax)(limit)) {
    result.memoryMax = limit;
  }

  return result;
};

export const backupAgeHours = (name: string, observedAt: DateTime.Utc) => {
  const match =
    /^(?<y>\d{4})(?<mo>\d{2})(?<d>\d{2})T(?<h>\d{2})(?<mi>\d{2})(?<s>\d{2})/u.exec(
      name
    )?.groups;

  if (match === undefined) {
    return null;
  }

  const created = Date.UTC(
    Number(match.y),
    Number(match.mo) - 1,
    Number(match.d),
    Number(match.h),
    Number(match.mi),
    Number(match.s)
  );

  return (DateTime.toEpochMillis(observedAt) - created) / 3_600_000;
};

export const retentionRefusedFrom = (journal: string) => {
  const published = journal.lastIndexOf("BACKUP_PUBLISHED");

  return (
    published !== -1 &&
    journal.slice(published).includes("BACKUP_RETENTION_ALARM")
  );
};

export const publishReceiptFrom = (journal: string) => {
  const gate =
    /\bBACKUP_PUBLISH_GATE waitedMs=(?<ms>\d+) timedOut=(?<timeout>true|false)\b/u.exec(
      journal
    );

  const publishWaitMs = count(gate?.groups?.ms);

  return publishWaitMs === null
    ? {}
    : {
        publishPauses: [...journal.matchAll(/\bBACKUP_PUBLISH_PAUSE step=/gu)]
          .length,
        publishTimedOut: gate?.groups?.timeout === "true",
        publishWaitMs,
      };
};

const Trees = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({ bytes: Count, directories: Count, files: Count })
  )
);

export const backupSizeFrom = (journal: string) => {
  const text = /\bBACKUP_PREFLIGHT_PASSED (?<trees>\{.*\})/u.exec(journal)
    ?.groups?.trees;

  const trees = Schema.decodeUnknownOption(Trees)(text);

  if (Option.isNone(trees)) {
    return {};
  }

  const size = { bytes: 0, entries: 0 };

  for (const tree of Object.values(trees.value)) {
    size.bytes += tree.bytes;
    size.entries += tree.files + tree.directories;
  }

  return { size };
};

const precopyMsFrom = (journal: string) => {
  const precopyMs = count(
    /\bBACKUP_PHASE precopy (?<ms>\d+)\b/u.exec(journal)?.groups?.ms
  );

  return precopyMs === null ? {} : { precopyMs };
};

export const stopMsFrom = (journal: string) => {
  const values = [...journal.matchAll(/\bBACKUP_STOP_MS (?<ms>\d+)\b/gu)];

  return count(values.at(-1)?.groups?.ms);
};

const Volumes = Schema.fromJsonString(
  Schema.Struct({
    bytes: Count,
    deleteCount: Count,
    fileCount: Count,
    volumes: Count,
  })
);

const Share = Schema.fromJsonString(
  Schema.Struct({
    newest: Schema.NullOr(
      Schema.Struct({
        archiveBytes: Count,
        format: Schema.Int,
        name: Schema.String,
      })
    ),
  })
);

const Slots = Schema.fromJsonString(
  Schema.Struct({
    alarm: Schema.Boolean,
    freeVolumeSlots: Count,
    maxVolumeSlots: Count,
  })
);

export interface HealthInput {
  readonly backupRoot: string;
  readonly mirrorRoot?: string | undefined;
  readonly bucket: string;
  readonly dataRoot: string;
  readonly healthUrl: string;
  readonly home: string;
  readonly publicIPv4: string;
  readonly sidecar: boolean;
  readonly splitDisks?: boolean;
  readonly weeklyDrill?: boolean;
}

const unreadable = (reason: string) =>
  new HostError({ operation: "health", reason });

const run = (props: ReadonlyMap<string, string>) => ({
  endedAt: unixInstant(props.get("ExecMainExitTimestamp")),
  result: props.get("Result") ?? "unknown",
  startedAt: unixInstant(props.get("ExecMainStartTimestamp")),
});

export const collectHealth = Effect.fn("Nest.health")(function* collectHealth(
  shell: Pick<Interface, "exec">,
  input: HealthInput,
  previousMemory?: typeof StopMemory.Type | null
) {
  const observedAt = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
  const unavailable: Record<string, string> = {};

  const bounded = (argv: readonly string[]) =>
    shell.exec([
      "timeout",
      "-k",
      "2",
      String(Duration.toSeconds(remoteCommandLimit)),
      ...argv,
    ]);

  const stdout = (argv: readonly string[]) =>
    bounded(argv).pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.succeed(result.stdout)
          : Effect.fail(
              unreadable(
                result.code === 124
                  ? "timed out"
                  : `exit ${String(result.code)}`
              )
            )
      )
    );

  const field = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: probeLimit,
        orElse: () => Effect.fail(unreadable("timed out")),
      }),
      Effect.result,
      Effect.map((result) => {
        if (Result.isSuccess(result)) {
          return result.success;
        }

        unavailable[name] = Schema.is(HostError)(result.failure)
          ? result.failure.reason
          : "malformed";

        return null;
      })
    );

  const show = (unit: string, properties: readonly string[]) =>
    stdout([
      "systemctl",
      "--user",
      "show",
      "--timestamp=unix",
      unit,
      ...properties.map((name) => `--property=${name}`),
    ]).pipe(Effect.map(parseShow));

  const unitState = (unit: string) =>
    show(unit, [
      "ActiveState",
      "NRestarts",
      "ActiveEnterTimestamp",
      "MainPID",
      "MemoryMax",
    ]).pipe(
      Effect.flatMap((props) => {
        const activeState = props.get("ActiveState");
        const nRestarts = count(props.get("NRestarts"));

        return activeState === undefined || nRestarts === null
          ? Effect.fail(unreadable("malformed"))
          : Effect.succeed({
              activeEnterTimestamp: unixInstant(
                props.get("ActiveEnterTimestamp")
              ),
              activeState,
              ...serviceLimits(props),
              nRestarts,
            });
      })
    );

  const health = Effect.gen(function* tailnetHealth() {
    const client = yield* HttpClient.HttpClient;
    const began = yield* Clock.currentTimeMillis;

    const response = yield* client.get(input.healthUrl).pipe(
      Effect.mapError(() => unreadable("unreachable")),
      Effect.timeoutOrElse({
        duration: Duration.seconds(10),
        orElse: () => Effect.fail(unreadable("timed out")),
      })
    );

    return {
      latencyMs: (yield* Clock.currentTimeMillis) - began,
      status: response.status,
    };
  });

  const listeners = readListeners({ exec: (argv) => bounded(argv) }).pipe(
    Effect.map((evidence) => {
      const { owned, foreign } = classifyListeners(
        evidence.text,
        evidence.unitCgroups
      );

      return {
        count: owned.length,
        expected: declaredListeners(input.publicIPv4, true, input.sidecar)
          .length,
        foreign: foreignReport(foreign),
      };
    })
  );

  const slots = bounded([
    "/usr/bin/python3",
    `${input.home}/.local/share/rat-king/bin/storage-maintenance.py`,
    "diagnose",
  ]).pipe(
    Effect.flatMap((result) =>
      Schema.decodeEffect(Slots)(result.stdout.split("\n")[0] ?? "")
    ),
    Effect.map((signal) => ({
      alarm: signal.alarm,
      free: signal.freeVolumeSlots,
      max: signal.maxVolumeSlots,
    }))
  );

  const objects = stdout([
    "/usr/bin/python3",
    "-c",
    healthScript,
    "volumes",
    input.bucket,
  ]).pipe(
    Effect.flatMap(Schema.decodeEffect(Volumes)),
    Effect.map((totals) => ({ ...totals, collection: input.bucket }))
  );

  const filesystem = stdout([
    "df",
    "-B1",
    "--output=size,used,avail,itotal,iused,iavail",
    input.dataRoot,
  ]).pipe(
    Effect.flatMap((text) => {
      const parsed = parseDf(text);

      return parsed === null
        ? Effect.fail(unreadable("malformed"))
        : Effect.succeed(parsed);
    })
  );

  const dirSizes = bounded(["cat", `${input.home}/${dataSizesFile}`]).pipe(
    Effect.flatMap((result) =>
      result.code === 0
        ? Schema.decodeEffect(Schema.fromJsonString(MeasuredSizes))(
            result.stdout
          ).pipe(Effect.mapError(() => unreadable("malformed")))
        : Effect.fail(unreadable("not measured yet or unreadable"))
    ),
    Effect.map(({ celld, measuredAt, seaweedfs }) => ({
      ageHours:
        (DateTime.toEpochMillis(observedAt) - measuredAt * 1000) / 3_600_000,
      celld,
      seaweedfs,
    }))
  );

  const lastRun = Effect.gen(function* backupRun() {
    const props = yield* show(backupService, [
      "Result",
      "ExecMainStartTimestamp",
      "ExecMainExitTimestamp",
      "MemoryPeak",
      "InvocationID",
    ]);

    const invocation = props.get("InvocationID") ?? "";

    const times = run(props);

    const journalRead = stdout([
      "journalctl",
      "--user",
      `--unit=${backupService}`,
      `_SYSTEMD_INVOCATION_ID=${invocation}`,
      "--output=cat",
      "--no-pager",
    ]);

    const journal = /^[0-9a-f]{32}$/u.test(invocation)
      ? yield* times.result === "success"
          ? journalRead
          : journalRead.pipe(
              Effect.timeout("15 seconds"),
              Effect.orElseSucceed(() => "")
            )
      : "";

    const observed =
      times.result === "success"
        ? times
        : { ...times, failurePhase: backupFailurePhase(journal) };

    return {
      memory:
        times.startedAt === null
          ? []
          : readStopMemoryJournal(
              journal,
              DateTime.toEpochMillis(times.startedAt)
            ),
      run: {
        ...observed,
        memoryPeak: count(props.get("MemoryPeak")),
        precopyCapacity: /\bBACKUP_PRECOPY_CAPACITY elapsedMs=/u.test(journal),
        ...precopyMsFrom(journal),
        ...publishReceiptFrom(journal),
        ...backupSizeFrom(journal),
        retentionRefused: retentionRefusedFrom(journal),
        snapshotCapacity: /\bBACKUP_SNAPSHOT_CAPACITY\b/u.test(journal),
        stopMs: stopMsFrom(journal),
        syncFallback: /\bBACKUP_SYNC_FALLBACK\b/u.test(journal),
      },
    };
  });

  const newest = stdout([
    "/usr/bin/python3",
    "-c",
    healthScript,
    "share",
    input.backupRoot,
  ]).pipe(
    Effect.flatMap(Schema.decodeEffect(Share)),
    Effect.flatMap(({ newest: found }) => {
      if (found === null) {
        return Effect.succeed(null);
      }

      const ageHours = backupAgeHours(found.name, observedAt);

      return ageHours === null
        ? Effect.fail(unreadable("malformed"))
        : Effect.succeed({ ...found, ageHours });
    })
  );

  const facts = yield* Effect.all(
    {
      celld: field("services.celld", unitState(nodeService)),
      dirSizes: field("storage.dirSizes", dirSizes),
      filesystem: field("storage.filesystem", filesystem),
      health: field("health", health),
      lastRun: field("backup.lastRun", lastRun),
      listeners: field("listeners", listeners),
      mirror:
        input.mirrorRoot === undefined
          ? Effect.succeed(null)
          : field(
              "backup.mirror",
              stdout([
                "/usr/bin/python3",
                "-c",
                mirrorHealth,
                input.mirrorRoot,
                input.bucket,
              ]).pipe(
                Effect.flatMap(
                  Schema.decodeEffect(Schema.fromJsonString(Count))
                )
              )
            ),
      newest: field("backup.newest", newest),
      nextRun: field(
        "backup.nextRun",
        show(backupTimer, ["NextElapseUSecRealtime"]).pipe(
          Effect.map((props) =>
            unixInstant(props.get("NextElapseUSecRealtime"))
          )
        )
      ),
      objects: field("storage.objects", objects),
      retention: field(
        "retention",
        show(retentionService, [
          "Result",
          "ExecMainStartTimestamp",
          "ExecMainExitTimestamp",
        ]).pipe(Effect.map(run))
      ),
      seaweedfs: field("services.seaweedfs", unitState(storeService)),
      slots: field("storage.slots", slots),
      stopMemory: field(
        "stopMemory",
        stdout(["/usr/bin/python3", "-c", healthScript, "memory"]).pipe(
          Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(StopMemory)))
        )
      ),
    },
    { concurrency: 4 }
  );

  const preStopHistory = rememberStopMemory(
    previousMemory?.preStopHistory ?? [],
    facts.lastRun?.memory ?? [],
    DateTime.toEpochMillis(observedAt)
  );

  const lag = facts.mirror === null ? {} : { mirrorLagSeconds: facts.mirror };

  return {
    ...lag,
    backup: {
      lastRun: facts.lastRun?.run ?? null,
      newest: facts.newest,
      nextRun: facts.nextRun,
      restoreDrill:
        input.weeklyDrill === true && restoreDrillCovers(observedAt),
      splitDisks: input.splitDisks ?? false,
    },
    health: facts.health ?? { latencyMs: null, status: null },
    listeners: facts.listeners,
    observedAt,
    retention: facts.retention,
    services: { celld: facts.celld, seaweedfs: facts.seaweedfs },
    stopMemory:
      facts.stopMemory === null || preStopHistory.length === 0
        ? facts.stopMemory
        : { ...facts.stopMemory, preStopHistory },
    storage: {
      dirSizes: facts.dirSizes,
      filesystem: facts.filesystem,
      objects: facts.objects,
      slots: facts.slots,
    },
    unavailable,
  } satisfies HealthFacts;
});
