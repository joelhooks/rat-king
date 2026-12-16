import { it } from "@effect/vitest";
import { DateTime, Schema } from "effect";
import { expect } from "vitest";

import {
  assess,
  defaultGrowthLimits,
  DigestJson,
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

it.prop(
  "volume growth warns one volume over the limit within 24 h, not at the limit",
  [epoch, integer(1, 1000), integer(1, 23)],
  ([start, base, hours]) => {
    const at150 = chain(start, [
      [0, base, 0],
      [hours * hour, base + volumeLimit, 0],
    ]);

    expect(at150.status).toBe("ok");

    const over = chain(start, [
      [0, base, 0],
      [hours * hour, base + volumeLimit + 1, 0],
    ]);

    expect(over.status).toBe("warn");
    expect(over.reasons).toEqual([
      `rat-king-cells volumes +${volumeLimit + 1} in ${hours.toFixed(1)} h (limit ${volumeLimit}/24 h)`,
    ]);
  }
);

it.prop(
  "growth sums small steps across many readings back to the oldest sample in the window",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const steps = Array.from({ length: 11 }, (_, index): Step => [
      (index + 1) * 2 * hour,
      base + (index + 1) * 14,
      0,
    ]);

    const digest = chain(start, [[0, base, 0], ...steps]);

    expect(digest.status).toBe("warn");
    expect(digest.reasons[0]).toContain(`volumes +${11 * 14} in 22.0 h`);
  }
);

it.prop(
  "growth older than 24 h drops out of the window",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const digest = chain(start, [
      [0, base, 0],
      [2 * hour, base + volumeLimit + 50, 0],
      [27 * hour, base + volumeLimit + 60, 0],
    ]);

    expect(digest.status).toBe("ok");
    expect(digest.objectHistory?.map((s) => s.volumes)).toEqual([
      base + volumeLimit + 60,
    ]);
  }
);

it.prop(
  "byte growth warns over the default 10 GB, and a configured limit replaces it",
  [epoch, integer(1, 1000), integer(1, 23)],
  ([start, volumes, hours]) => {
    const steps = [
      [0, volumes, 50_000_000_000],
      [hours * hour, volumes, 50_000_000_000 + byteLimit],
    ] as const;

    expect(chain(start, steps).status).toBe("ok");

    const over = chain(start, [
      steps[0],
      [hours * hour, volumes, 50_000_000_000 + byteLimit + 1],
    ]);

    expect(over.status).toBe("warn");
    expect(over.reasons).toEqual([
      `rat-king-cells bytes +9.31 GiB in ${hours.toFixed(1)} h (limit 9.31 GiB/24 h)`,
    ]);

    const previous = chain(start, [steps[0]]);

    const facts = withObjectHistory(
      reading(start + hours * hour, volumes, 50_000_000_000 + 2_000_000_000),
      previous
    );

    expect(assess(facts, previous).status).toBe("ok");
    expect(
      assess(facts, previous, { ...defaultGrowthLimits, bytes: 1_000_000_000 })
        .reasons
    ).toEqual([
      `rat-king-cells bytes +1.86 GiB in ${hours.toFixed(1)} h (limit 0.93 GiB/24 h)`,
    ]);
  }
);

it.prop(
  "a digest written before history existed seeds the window from its own reading",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const legacy = reading(start, base, 0);
    const previous: HealthDigest = { ...legacy, ...assess(legacy) };

    expect(previous.objectHistory).toBeUndefined();

    const digest = digestOf(
      reading(start + 3 * hour, base + volumeLimit + 1, 0),
      previous
    );

    expect(digest.status).toBe("warn");
    expect(digest.objectHistory).toHaveLength(2);
  }
);

it.prop(
  "frequent readings thin to one sample an hour, so the history stays bounded",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const steps = Array.from({ length: 24 * 6 }, (_, index): Step => [
      (index + 1) * 10 * minute,
      base,
      0,
    ]);

    const digest = chain(start, [[0, base, 0], ...steps]);

    expect(digest.objectHistory?.length).toBeLessThanOrEqual(26);
    expect(digest.objectHistory?.length).toBeGreaterThanOrEqual(24);
  }
);

it.prop(
  "history survives the digest's JSON round trip and shows in the summary",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const digest = chain(start, [
      [0, base, 0],
      [4 * hour, base + 7, 2 * 1024 ** 3],
    ]);

    const decoded = Schema.decodeSync(DigestJson)(
      Schema.encodeSync(DigestJson)(digest)
    );

    expect(decoded.objectHistory).toHaveLength(2);
    expect(summarize(decoded)).toContain("growth 4.0h +7 volumes +2.00 GiB");
  }
);

it.prop(
  "no objects reading means no growth finding and no new sample",
  [epoch, integer(1, 1000)],
  ([start, base]) => {
    const previous = chain(start, [[0, base, 0]]);

    const blind = {
      ...reading(start + hour, base, 0),
      storage: { dataDirs: null, objects: null, slots: null },
    };

    const carried = withObjectHistory(blind, previous);

    expect(assess(carried, previous)).toEqual({ reasons: [], status: "ok" });
    expect(carried.objectHistory).toHaveLength(1);
  }
);
