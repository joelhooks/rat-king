import { DateTime, Schema } from "effect";

const HOUR_MS = 3_600_000;

const DAY_MS = 24 * HOUR_MS;

const GIB = 1024 ** 3;

const ENTRY_BYTES = 4096;

const KEEP_MS = 98 * HOUR_MS;

const STALE_MS = 12 * HOUR_MS;

const MOST_NIGHTS = 60;

const KEEP_SIZES = 8;

const SPEED_RUNS = 3;

export const SLOT_DAYS_FLOOR = 14;

export const BACKUP_NIGHTS_FLOOR = 5;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const RunwaySample = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  dataFree: Schema.NullOr(Count),
  slotsUsed: Schema.NullOr(Count),
});

export const BackupSize = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  bytes: Count,
  copyMs: Schema.optionalKey(Count),
  entries: Count,
  runMs: Schema.optionalKey(Count),
});

export interface Point {
  readonly at: number;
  readonly value: number;
}

interface Unknown {
  readonly kind: "unknown";
  readonly reason: string;
}

interface Window {
  readonly from: number;
  readonly to: number;
}

const readings = {
  day: { from: 24, to: 50 },
  threeDays: { from: 72, to: 96 },
};

const backups = {
  day: { from: 20, to: 50 },
  threeDays: { from: 68, to: 122 },
};

const hours = (ms: number) => (ms / HOUR_MS).toFixed(1);

const slope = (
  points: readonly Point[],
  last: Point,
  { from, to }: Window
): number | undefined => {
  const start = points.findLast(
    ({ at }) => at <= last.at - from * HOUR_MS && at >= last.at - to * HOUR_MS
  );

  return start === undefined
    ? undefined
    : (last.value - start.value) / (last.at - start.at);
};

const usePerMs = (
  points: readonly Point[],
  windows: typeof readings
): Unknown | { readonly kind: "measured"; readonly rate: number } => {
  const [first] = points;
  const last = points.at(-1);

  if (first === undefined || last === undefined) {
    return { kind: "unknown", reason: "no reading yet" };
  }

  const day = slope(points, last, windows.day);

  if (day === undefined) {
    return {
      kind: "unknown",
      reason: `no reading from a day earlier, readings cover ${hours(last.at - first.at)} h`,
    };
  }

  return {
    kind: "measured",
    rate: Math.max(0, day, slope(points, last, windows.threeDays) ?? 0),
  };
};

export type SlotDays =
  | Unknown
  | {
      readonly days: number;
      readonly kind: "measured";
      readonly perDay: number;
    };

export const slotDays = (used: readonly Point[], free: number): SlotDays => {
  const pace = usePerMs(used, readings);

  return pace.kind === "unknown"
    ? pace
    : {
        days: free / (pace.rate * DAY_MS),
        kind: "measured",
        perDay: pace.rate * DAY_MS,
      };
};

export const backupNeed = (
  { bytes, entries }: Pick<typeof BackupSize.Type, "bytes" | "entries">,
  archive: boolean
) =>
  archive
    ? bytes + ENTRY_BYTES * entries + Math.max(GIB, Math.floor(bytes / 20))
    : 3 * bytes;

export type BackupNights =
  | Unknown
  | { readonly kind: "measured"; readonly nights: number };

const nightsUntil = (fits: (night: number) => boolean): BackupNights => ({
  kind: "measured",
  nights:
    Array.from({ length: MOST_NIGHTS }, (_, night) => night).find(
      (night) => !fits(night)
    ) ?? MOST_NIGHTS,
});

const firstNightAfter = (last: number, nextStart: number) =>
  Math.max(1, Math.round((nextStart - last) / DAY_MS));

export interface TimedRun extends Point {
  readonly ms: number | undefined;
}

interface TimeInput {
  readonly limitMs: (bytes: number) => number;
  readonly nextStart: number;
  readonly runs: readonly TimedRun[];
}

export const timeNights = ({
  limitMs,
  nextStart,
  runs,
}: TimeInput): BackupNights => {
  const growth = usePerMs(runs, backups);
  const size = runs.at(-1);

  if (size === undefined || growth.kind === "unknown") {
    return {
      kind: "unknown",
      reason: `backup sizes: ${growth.kind === "unknown" ? growth.reason : "none"}`,
    };
  }

  const paces = runs
    .flatMap(({ ms, value }) =>
      ms === undefined || value === 0 ? [] : [ms / value]
    )
    .slice(-SPEED_RUNS);

  if (paces.length === 0) {
    return { kind: "unknown", reason: "no backup time measured yet" };
  }

  const firstNight = firstNightAfter(size.at, nextStart);

  return nightsUntil((night) => {
    const bytes = size.value + growth.rate * DAY_MS * (firstNight + night);

    return Math.max(...paces) * bytes < limitMs(bytes);
  });
};

interface NightsInput {
  readonly free: readonly Point[];
  readonly needs: readonly Point[];
  readonly nextStart: number;
  readonly now: number;
}

export const backupNights = ({
  free,
  needs,
  nextStart,
  now,
}: NightsInput): BackupNights => {
  const need = usePerMs(needs, backups);

  const used = usePerMs(
    free.map(({ at, value }) => ({ at, value: -value })),
    readings
  );

  const size = needs.at(-1);
  const room = free.at(-1);

  if (size === undefined || need.kind === "unknown") {
    return {
      kind: "unknown",
      reason: `backup sizes: ${need.kind === "unknown" ? need.reason : "none"}`,
    };
  }

  if (room === undefined || used.kind === "unknown") {
    return {
      kind: "unknown",
      reason: `free space outside a backup: ${used.kind === "unknown" ? used.reason : "none"}`,
    };
  }

  if (now - room.at > STALE_MS) {
    return {
      kind: "unknown",
      reason: `free space outside a backup last read ${hours(now - room.at)} h ago`,
    };
  }

  const firstNight = firstNightAfter(size.at, nextStart);

  return nightsUntil((night) => {
    const start = nextStart + night * DAY_MS;

    const missingBytes =
      size.value +
      need.rate * DAY_MS * (firstNight + night) -
      (room.value - used.rate * (start - room.at));

    return missingBytes < 0.5;
  });
};

export const keepSamples = <A>(
  samples: readonly A[],
  millisOf: (sample: A) => number,
  now: number
) => {
  const hourly = new Map<number, A>();

  for (const sample of samples) {
    const at = millisOf(sample);

    if (at <= now && at > now - KEEP_MS) {
      hourly.set(Math.floor(at / HOUR_MS), sample);
    }
  }

  return [...hourly.values()];
};

export const keepSizes = (
  sizes: readonly (typeof BackupSize.Type)[],
  latest: typeof BackupSize.Type | undefined
) => {
  if (latest === undefined) {
    return sizes;
  }

  const at = DateTime.toEpochMillis(latest.at);

  const startOf = (size: typeof BackupSize.Type) =>
    DateTime.toEpochMillis(size.at);

  return sizes.some((size) => startOf(size) > at)
    ? sizes
    : [...sizes.filter((size) => startOf(size) < at), latest].slice(
        -KEEP_SIZES
      );
};
