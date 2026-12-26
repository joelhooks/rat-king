import { it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  addressBreaches,
  CACHE_REPEAT_MS,
} from "../../../stacks/nest/alarm-cache.ts";
import type { CacheBreachValue } from "../../../stacks/nest/alarm-cache.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import { healthy, MINUTE, recorder, settings } from "./maintenance-fixtures.ts";
import { integer } from "./nest-rule-generators.ts";

const HOUR = 60 * MINUTE;

const Step = Schema.Struct({
  breaches: Schema.Array(
    Schema.Struct({
      fullRewrites: integer(10, 99),
      session: Schema.Literals([0, 1, 2, 3, 4]),
    })
  ).check(Schema.isMaxLength(6)),
  known: Schema.Boolean,
  minutes: Schema.Literals([15, 60, 180, 360]),
});

const breachesAt = (step: typeof Step.Type, now: number) =>
  step.breaches.map(({ fullRewrites, session }) => ({
    fullRewrites,
    host: "host-a",
    hour: DateTime.formatIso(DateTime.makeUnsafe(now - (now % HOUR))),
    recipient: `owner-${session % 2}`,
    session: `session-${session}`,
  }));

const recent = (file: readonly CacheBreachValue[], now: number) =>
  file.filter(({ hour }) => now - Date.parse(hour) < 6 * HOUR);

it.effect.prop(
  "a session that rebuilt its cache too often warns its recipient and the standing owner, never pages or broadcasts, repeats only while it goes on after six hours, and clears six hours after the last bad hour",
  { steps: Schema.NonEmptyArray(Step) },
  ({ steps }) =>
    Effect.gen(function* proveCache() {
      const output = recorder();
      const file: CacheBreachValue[] = [];
      let journal = emptyJournal;
      let last: number | null = null;
      let now = 1_800_000_000_000;

      for (const step of steps) {
        const before = output.sent.length;
        now += step.minutes * MINUTE;
        file.push(...breachesAt(step, now));

        journal = yield* alarmCycle(
          journal,
          { ...healthy, cacheBreaches: step.known ? [...file] : null },
          now,
          { ...settings, owners: { "cache.rewrites": "cache-desk" } },
          output.ports
        );

        const current = recent(file, now);

        const expected: string[] = [];

        if (step.known && current.length > 0) {
          if (last === null || now - last >= CACHE_REPEAT_MS) {
            last = now;
            expected.push(
              "fire cache-desk",
              ...new Set(current.map(({ recipient }) => `fire ${recipient}`))
            );
          }
        } else if (step.known && last !== null) {
          last = null;
          expected.push("clear cache-desk");
        }

        const sent = output.sent
          .slice(before)
          .filter(({ key }) => key === "cache.rewrites");

        expect(
          sent
            .flatMap(({ recipients, text }) =>
              recipients.map(
                (name) => `${text.startsWith("🚨") ? "fire" : "clear"} ${name}`
              )
            )
            .toSorted()
        ).toEqual(expected.toSorted());

        const worst = [
          ...new Set(
            current
              .toSorted((a, b) => b.fullRewrites - a.fullRewrites)
              .map(({ session }) => session)
          ),
        ];

        for (const { text } of sent.filter((item) =>
          item.text.startsWith("🚨")
        )) {
          expect(text).toContain(`${worst.length} Claude session`);
          expect(text.match(/session-\d/gu)).toHaveLength(
            Math.min(3, worst.length)
          );
        }
      }

      expect(output.pages).toEqual([]);
    }),
  { arbitrary: { runs: 300 } }
);

const Reader = Schema.Struct({
  alive: Schema.UndefinedOr(Schema.Boolean),
  leads: Schema.Boolean,
  owner: Schema.NullOr(Schema.Literals(["operator", "desk"])),
});

it.prop(
  "a worker's breach goes to the desk that owns it; a session that has no owner, reports to the operator or leads others hears itself; a session no live reader belongs to has no recipient",
  { known: Schema.Boolean, reader: Reader },
  ({ known, reader }) => {
    const [breach] = addressBreaches(
      [
        {
          fullRewrites: 10,
          host: "host-a",
          hour: "2026-12-17T11:00Z",
          session: "session-a",
        },
      ],
      [
        {
          ...(reader.alive === undefined ? undefined : { alive: reader.alive }),
          name: "row",
          owner: reader.owner,
          session: known ? "session-a" : "session-b",
        },
        { name: "other", owner: reader.leads ? "row" : "desk" },
      ],
      "operator"
    );

    const told = reader.owner === "desk" && !reader.leads ? "desk" : "row";

    expect(breach?.recipient).toBe(
      known && reader.alive !== false ? told : undefined
    );
  }
);
