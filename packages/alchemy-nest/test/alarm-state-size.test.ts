import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { STRANDED_MAIL_MS } from "../../../stacks/nest/alarm-stranded.ts";
import { AlarmJournal, emptyJournal } from "../../../stacks/nest/alarm.ts";
import type { AlarmJournalValue } from "../../../stacks/nest/alarm.ts";
import { healthy, MINUTE, recorder, runTicks } from "./maintenance-fixtures.ts";

const start = 1_800_000_000_000;

const JournalJson = Schema.fromJsonString(AlarmJournal);

const Name = Schema.Literals(["reader-a", "reader-b", "reader-c"]);

const Mail = Schema.Literals(["absent", "drained", "retired", "stranded"]);

const Tick = Schema.Record(Name, Mail);

const sighting = (name: string, mail: typeof Mail.Type, now: number) => ({
  alive: mail === "drained",
  health: {
    complete: true,
    lastAck: null,
    lease: {
      expiresAt: now + MINUTE,
      generation: 1,
      holder: "session-invalid",
      pane: null,
    },
    oldestWake:
      mail === "drained"
        ? null
        : {
            at: start - STRANDED_MAIL_MS - 1,
            id: "fixture-id",
            sender: "sender-invalid",
          },
    quietUnacked: 0,
    retired: mail === "retired",
  },
  lastProgressAt: now,
  name,
  owner: `${name}-owner`,
  retired: mail === "retired",
});

const keysOf = (names: Iterable<string>) =>
  [...names].map((name) => `mail.stranded/${name}`).toSorted();

it.effect.prop(
  "the alarm journal keeps only unfinished incidents and unretired targets, however many readers pass through, and still announces every incident once",
  [Schema.Array(Tick).check(Schema.isMinLength(2), Schema.isMaxLength(12))],
  ([ticks]) =>
    Effect.gen(function* churn() {
      const { ports, sent } = recorder();
      const firing = new Set<string>();
      let journal: AlarmJournalValue = emptyJournal;

      for (const [index, tick] of ticks.entries()) {
        const now = start + index * MINUTE;
        const cleared = new Set<string>();
        const announced: string[] = [];
        const before = sent.length;

        for (const [name, mail] of Object.entries(tick)) {
          if (mail === "stranded" && !firing.has(name)) {
            firing.add(name);
            announced.push(`🚨 ${name}`);
          } else if (mail === "drained" && firing.delete(name)) {
            cleared.add(name);
            announced.push(`✅ ${name}`);
          } else if (mail === "retired") {
            firing.delete(name);
          }
        }

        const passing = Array.from({ length: 50 }, (_, serial) =>
          sighting(`passing-${index}-${serial}`, "drained", now)
        );

        journal = yield* runTicks(
          journal,
          [
            {
              at: now,
              facts: {
                ...healthy,
                wakes: [
                  ...passing,
                  ...Object.entries(tick).flatMap(([name, mail]) =>
                    mail === "absent" ? [] : [sighting(name, mail, now)]
                  ),
                ],
              },
            },
          ],
          ports
        );

        expect(
          sent
            .slice(before)
            .map(
              ({ key, text }) =>
                `${text.startsWith("✅") ? "✅" : "🚨"} ${key.replace("mail.stranded/", "")}`
            )
            .toSorted()
        ).toEqual(announced.toSorted());

        for (const { key, recipients } of sent.slice(before)) {
          expect(recipients).toContain(
            `${key.replace("mail.stranded/", "")}-owner`
          );
        }

        journal = yield* Schema.encodeEffect(JournalJson)(journal).pipe(
          Effect.flatMap(Schema.decodeEffect(JournalJson))
        );

        expect(Object.keys(journal.alarms).toSorted()).toEqual(
          keysOf([...firing, ...cleared])
        );
        expect(
          Object.entries(journal.mailRecipients ?? {})
            .flatMap(([key, names]) => (names.length === 0 ? [] : [key]))
            .toSorted()
        ).toEqual(keysOf(firing));
        expect(
          journal.sources.wakeTargets?.filter(
            ({ name }) =>
              name.startsWith("passing-") ||
              Object.entries(tick).some(
                ([known, mail]) => known === name && mail === "retired"
              )
          )
        ).toEqual([]);
      }
    }),
  { arbitrary: { runs: 40 }, timeout: 60_000 }
);
