import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { AlarmJournal, emptyJournal } from "../../../stacks/nest/alarm.ts";
import {
  MINUTE,
  healthy,
  recorder,
  runTicks,
  settings,
} from "./maintenance-fixtures.ts";

const start = 1_800_000_000_000;

const legacyFacts = {
  ...healthy,
  failed: ["quarantine"],
  measurementFailed: true,
};

it.effect.prop(
  "a digest.fail raised only by the old quarantine measurement clears once, and the quarantine incident goes silently",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 2 })),
    Schema.Int.check(Schema.isBetween({ maximum: 30, minimum: 1 })),
  ],
  ([misses, gap]) =>
    Effect.gen(function* retirement() {
      const before = recorder();

      const ticks = Array.from({ length: misses }, (_, index) => ({
        at: start + index * MINUTE,
        facts: legacyFacts,
      }));

      const raised = yield* runTicks(emptyJournal, ticks, before.ports);

      expect(raised.alarms["digest.fail"]?.value).toBe("firing");
      expect(raised.sources.measurementMisses).toBe(2);

      const since = start - 2 * 60 * MINUTE;

      const stored = yield* Schema.encodeEffect(AlarmJournal)(raised);

      const legacy = yield* Schema.decodeUnknownEffect(AlarmJournal)({
        ...stored,
        alarms: {
          ...stored.alarms,
          "quarantine.growth": {
            context: { lastSent: since, severity: "warn", since },
            value: "firing",
          },
        },
        notices: [
          {
            incident: since,
            key: "quarantine.growth",
            kind: "fire",
            recipients: [settings.broadcast],
            text: "Quarantine is growing",
          },
        ],
      });

      const after = recorder();
      const healedAt = start + (misses - 1 + gap) * MINUTE;

      const healed = yield* runTicks(
        legacy,
        [{ at: healedAt, facts: healthy }],
        after.ports
      );

      expect(healed.alarms["digest.fail"]?.value).not.toBe("firing");
      expect(healed.alarms["quarantine.growth"]).toBeUndefined();
      expect(healed.sources.measurementMisses).toBeUndefined();
      expect(after.pages).toEqual([]);
      expect(after.sent.map(({ key }) => key)).toEqual(["digest.fail"]);
    }),
  { arbitrary: { runs: 20 } }
);
