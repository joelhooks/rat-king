import { it } from "@effect/vitest";
import { DateTime, Schema } from "effect";
import { expect } from "vitest";

import {
  assess,
  defaultGrowthLimits,
  DigestJson,
  growthHistoryLimit,
  objectGrowth,
  summarize,
  withObjectHistory,
} from "../../../stacks/nest/health.ts";
import type { HealthDigest, HealthFacts } from "../../../stacks/nest/health.ts";
import { epoch, integer, minute } from "./nest-rule-generators.ts";

const at = DateTime.makeUnsafe;

const hour = 60 * minute;

const objects = (volumes: number, bytes: number) => ({
  bytes,
  collection: "rat-king-cells",
  deleteCount: 0,
  fileCount: 1,
  volumes,
});

const reading = (now: number, volumes: number, bytes: number): HealthFacts => ({
  backup: {
    lastRun: null,
    newest: { ageHours: 0, archiveBytes: 1, format: 4, name: "example" },
    nextRun: null,
  },
  health: { latencyMs: 0, status: 200 },
  listeners: null,
  observedAt: at(now),
  retention: null,
  services: { celld: null, seaweedfs: null },
  storage: { dataDirs: null, objects: objects(volumes, bytes), slots: null },
  unavailable: {},
});

const digestOf = (
  facts: HealthFacts,
  previous: HealthDigest | undefined
): HealthDigest => {
  const carried = withObjectHistory(facts, previous);

  return { ...carried, ...assess(carried, previous) };
};

type Step = readonly [number, number, number];

const chain = (start: number, [head, ...rest]: readonly [Step, ...Step[]]) => {
  const step = (previous: HealthDigest | undefined, [offset, v, b]: Step) =>
    digestOf(reading(start + offset, v, b), previous);

  let digest = step(undefined, head);

  for (const next of rest) {
    digest = step(digest, next);
  }

  return digest;
};

const volumeLimit = defaultGrowthLimits.volumes;

const byteLimit = defaultGrowthLimits.bytes;

const unknown = (reason: string) => [
  `rat-king-cells 24 h growth unknown: ${reason}`,
];

it.prop(
  "volume growth warns one volume over the limit against a baseline at least 24 h old, not at the limit",
  [epoch, integer(1, 1000), integer(0, 600)],
  ([start, base, extra]) => {
    const now = 24 * hour + extra * minute;
    const span = (now / hour).toFixed(1);

    const atLimit = chain(start, [
      [0, base, 0],
      [now, base + volumeLimit, 0],
    ]);

    expect(atLimit.reasons).toEqual([]);
    expect(atLimit.status).toBe("ok");

    const over = chain(start, [
      [0, base, 0],
      [now, base + volumeLimit + 1, 0],
    ]);

    expect(over.status).toBe("warn");
    expect(over.reasons).toEqual([
      `rat-king-cells volumes +${volumeLimit + 1} in ${span} h (limit ${volumeLimit}/24 h)`,
    ]);
  }
);

it.prop(
  "in-window readings alone never pass: growth is unknown with the span they cover",
  [epoch, integer(1, 1000), integer(1, 23)],
  ([start, base, hours]) => {
    const sparse = chain(start, [
      [0, base, 0],
      [hours * hour, base, 0],
    ]);

    expect(sparse.status).toBe("warn");
    expect(sparse.reasons).toEqual(
      unknown(`readings cover only ${hours.toFixed(1)} h`)
    );
    expect(summarize(sparse).split("growth unknown")).toHaveLength(2);
  }
);

it.prop(
  "the first digest has no earlier reading and reports growth unknown",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const first = chain(start, [[0, base, 0]]);

    expect(first.status).toBe("warn");
    expect(first.reasons).toEqual(unknown("no earlier reading"));
  }
);

it.prop(
  "a missing objects reading is unknown, never ok, and keeps the history",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const previous = chain(start, [[0, base, 0]]);

    const blind = {
      ...reading(start + 25 * hour, base, 0),
      storage: { dataDirs: null, objects: null, slots: null },
    };

    const carried = withObjectHistory(blind, previous);

    expect(assess(carried, previous)).toEqual({
      reasons: ["objects 24 h growth unknown: no current objects reading"],
      status: "warn",
    });
    expect(carried.objectHistory).toHaveLength(1);

    const reported = {
      ...carried,
      unavailable: { "storage.objects": "timed out" },
    };

    expect(assess(reported, previous)).toEqual({
      reasons: ["storage.objects unavailable: timed out"],
      status: "warn",
    });
  }
);

it.prop(
  "thinning keeps the newest reading older than the window as the baseline",
  [epoch],
  ([start]) => {
    const digest = chain(start, [
      [0, 1000, 0],
      [hour / 2, 1000, 0],
      [hour, 1100, 0],
      [24 * hour + hour / 2, 1160, 0],
    ]);

    expect(digest.status).toBe("warn");
    expect(digest.reasons).toEqual([
      `rat-king-cells volumes +160 in 24.0 h (limit ${volumeLimit}/24 h)`,
    ]);
  }
);

it.prop(
  "thinning keeps the newest reading at or before the cutoff, not the first of its hour",
  [epoch],
  ([start]) => {
    const digest = chain(start, [
      [0, 1000, 0],
      [hour / 2, 1100, 0],
      [hour, 1100, 0],
      [24 * hour + hour / 2, 1160, 0],
    ]);

    expect(digest.status).toBe("ok");
    expect(summarize(digest)).toContain("growth 24.0h +60 volumes");
  }
);

it.prop(
  "dense readings thin per 10-minute slot and never drop a later baseline",
  [epoch],
  ([start]) => {
    const dense = Array.from({ length: 46 }, (_, index): Step => [
      2 * hour + index * minute,
      1100,
      0,
    ]);

    const digest = chain(start, [
      [0, 1000, 0],
      [hour + 30 * minute, 1100, 0],
      [hour + 45 * minute, 1100, 0],
      ...dense,
      [25 * hour + 30 * minute, 1160, 0],
    ]);

    expect(digest.status).toBe("ok");
    expect(summarize(digest)).toContain("growth 24.0h +60 volumes");
  }
);

it.prop(
  "growth is measured from the newest reading at or before now minus 24 h",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const steps = Array.from({ length: 13 }, (_, index): Step => [
      (index + 1) * 2 * hour,
      base + (index + 1) * 13,
      0,
    ]);

    const digest = chain(start, [[0, base, 0], ...steps]);

    expect(digest.status).toBe("warn");
    expect(digest.reasons).toEqual([
      `rat-king-cells volumes +${12 * 13} in 24.0 h (limit ${volumeLimit}/24 h)`,
    ]);
  }
);

it.prop(
  "growth before the baseline drops out of the window",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const digest = chain(start, [
      [0, base, 0],
      [2 * hour, base + volumeLimit + 50, 0],
      [27 * hour, base + volumeLimit + 60, 0],
    ]);

    expect(digest.reasons).toEqual([]);
    expect(digest.objectHistory?.map((s) => s.volumes)).toEqual([
      base + volumeLimit + 50,
      base + volumeLimit + 60,
    ]);
  }
);

it.prop(
  "byte growth warns over the default 10 GB, and a configured limit replaces it",
  [epoch, integer(1, 1000), integer(0, 600)],
  ([start, volumes, extra]) => {
    const now = 24 * hour + extra * minute;
    const span = (now / hour).toFixed(1);

    const steps = [
      [0, volumes, 50_000_000_000],
      [now, volumes, 50_000_000_000 + byteLimit],
    ] as const;

    expect(chain(start, steps).status).toBe("ok");

    const over = chain(start, [
      steps[0],
      [now, volumes, 50_000_000_000 + byteLimit + 1],
    ]);

    expect(over.status).toBe("warn");
    expect(over.reasons).toEqual([
      `rat-king-cells bytes +9.31 GiB in ${span} h (limit 9.31 GiB/24 h)`,
    ]);

    const previous = chain(start, [steps[0]]);

    const facts = withObjectHistory(
      reading(start + now, volumes, 50_000_000_000 + 2_000_000_000),
      previous
    );

    expect(assess(facts, previous).status).toBe("ok");
    expect(
      assess(facts, previous, { ...defaultGrowthLimits, bytes: 1_000_000_000 })
        .reasons
    ).toEqual([
      `rat-king-cells bytes +1.86 GiB in ${span} h (limit 0.93 GiB/24 h)`,
    ]);
  }
);

it.prop(
  "a digest written before history existed seeds the baseline from its own reading",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const legacy = reading(start, base, 0);
    const previous: HealthDigest = { ...legacy, ...assess(legacy) };

    expect(previous.objectHistory).toBeUndefined();

    const digest = digestOf(
      reading(start + 25 * hour, base + volumeLimit + 1, 0),
      previous
    );

    expect(digest.status).toBe("warn");
    expect(digest.reasons[0]).toContain(
      `volumes +${volumeLimit + 1} in 25.0 h`
    );
    expect(digest.objectHistory).toHaveLength(2);
  }
);

it.prop(
  "frequent readings thin to one sample per 10-minute slot, so the history stays bounded and exact",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const steps = Array.from({ length: 48 * 6 }, (_, index): Step => [
      (index + 1) * 10 * minute,
      base,
      0,
    ]);

    const digest = chain(start, [[0, base, 0], ...steps]);

    expect(digest.objectHistory?.length).toBeLessThanOrEqual(
      growthHistoryLimit
    );
    expect(digest.reasons).toEqual([]);

    const growing = chain(start, [
      [0, base, 0],
      ...steps.map(([offset]): Step => [
        offset,
        base + offset / (10 * minute),
        0,
      ]),
    ]);

    const measured = objectGrowth(growing);

    expect(growing.objectHistory?.length).toBeLessThanOrEqual(
      growthHistoryLimit
    );
    expect(measured.kind).toBe("measured");

    if (measured.kind === "measured") {
      expect(measured.hours).toBe(24);
      expect(measured.volumes).toBe(144);
    }
  }
);

it.prop(
  "a clock rollback keeps the newer samples and leaves them out of the window maths",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const ahead = chain(start, [
      [0, base, 0],
      [30 * hour, base + volumeLimit + 1, 0],
    ]);

    const rolled = digestOf(reading(start + 25 * hour, base + 5, 0), ahead);

    expect(rolled.objectHistory?.map((s) => s.volumes)).toEqual([
      base,
      base + 5,
      base + volumeLimit + 1,
    ]);
    expect(rolled.reasons).toEqual([]);
  }
);

it.prop(
  "history survives the digest's JSON round trip and shows in the summary",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const digest = chain(start, [
      [0, base, 0],
      [24 * hour, base + 7, 2 * 1024 ** 3],
    ]);

    const decoded = Schema.decodeSync(DigestJson)(
      Schema.encodeSync(DigestJson)(digest)
    );

    expect(decoded.objectHistory).toHaveLength(2);
    expect(summarize(decoded)).toContain("growth 24.0h +7 volumes +2.00 GiB");
  }
);

it.prop(
  "repeated clock rollbacks cannot grow the history past its cap",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    let digest = chain(start, [[300 * hour, base, 0]]);

    for (let step = 1; step <= 200; step += 1) {
      digest = digestOf(
        reading(start + 300 * hour - step * minute, base + step, 0),
        digest
      );
    }

    expect(digest.objectHistory?.length).toBeLessThanOrEqual(
      growthHistoryLimit
    );
    expect(digest.objectHistory?.some((s) => s.volumes === base + 200)).toBe(
      true
    );
  }
);

it.prop(
  "a run with no objects reading keeps the sample already taken at its timestamp",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const previous = chain(start, [
      [0, base, 0],
      [hour, base + 3, 0],
    ]);

    const blind = {
      ...reading(start + hour, base, 0),
      storage: { dataDirs: null, objects: null, slots: null },
    };

    expect(
      withObjectHistory(blind, previous).objectHistory?.map((s) => s.volumes)
    ).toEqual([base, base + 3]);
  }
);

it.prop(
  "the summary signs shrinking growth without a plus",
  [epoch, integer(100, 1000)],
  ([start, base]) => {
    const digest = chain(start, [
      [0, base, 4 * 1024 ** 3],
      [24 * hour, base - 7, 2 * 1024 ** 3],
    ]);

    expect(summarize(digest)).toContain("growth 24.0h -7 volumes -2.00 GiB");
  }
);
