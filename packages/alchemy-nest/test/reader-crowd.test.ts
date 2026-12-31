import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import { healthy, recorder, settings } from "./maintenance-fixtures.ts";

const Step = Schema.Struct({
  first: Schema.Literals([0, 50]),
  hosts: Schema.Literals(["all", "some", "none"]),
  minutes: Schema.Literals([1, 60, 120]),
  stuck: Schema.Union([
    Schema.Literals([0, 1, 9, 10]),
    Schema.Int.check(Schema.isBetween({ maximum: 170, minimum: 0 })),
  ]),
});

const REPEAT_MS = 120 * 60_000;

const due = (last: number | null, now: number) =>
  last === null || now - last >= REPEAT_MS;

const ownerOf = (index: number) =>
  index % 7 === 6 ? null : `owner-${index % 21}`;

const stuckReaders = ({ first, stuck }: typeof Step.Type) =>
  Array.from({ length: stuck }, (_, offset) => {
    const index = first + offset;

    return {
      host: `host-${index % 3}`,
      idleSeconds: 301 + offset,
      lastError:
        index % 2 === 0 ? null : "MailboxClientError/MailboxUnavailable",
      name: `reader-${index}`,
      owner: ownerOf(index),
      state: index % 5 === 0 ? "Retrying" : "Live",
      verdict: "stuck" as const,
    };
  });

it.effect.prop(
  "ten or more stuck readers send one message to the desk, repeated after two hours, with the number and up to five names as they are then and no advice to restart them one by one; the owners hear nothing until every reader has recovered, fewer than ten still tell each owner and say what to do, and hosts that can't be read never clear an alarm",
  { steps: Schema.NonEmptyArray(Step) },
  ({ steps }) =>
    Effect.gen(function* prove() {
      const output = recorder();
      let journal = emptyJournal;
      let crowdSent: number | null = null;
      let fewSent: number | null = null;
      let now = 1_000_000_000;

      for (const step of [
        ...steps,
        { first: 0, hosts: "all", minutes: 1, stuck: 0 } as const,
      ]) {
        const before = output.sent.length;
        const seen = stuckReaders(step);
        now += step.minutes * 60_000;

        journal = yield* alarmCycle(
          journal,
          {
            ...healthy,
            readers:
              step.hosts === "none"
                ? null
                : { complete: step.hosts === "all", seen },
          },
          now,
          { ...settings, owners: { readers: "desk-invalid" } },
          output.ports
        );

        const sent = output.sent
          .slice(before)
          .filter(({ key }) => key.startsWith("readers."));

        const visible = step.hosts === "none" ? 0 : step.stuck;
        const recovered = step.hosts === "all" && step.stuck === 0;

        const crowded: boolean =
          visible >= 10 || (crowdSent !== null && visible > 0);

        const expected: string[] = [];

        if (crowded && due(crowdSent, now)) {
          expected.push("fire readers.crowd desk-invalid");
          crowdSent = now;
        }

        if (recovered && crowdSent !== null) {
          expected.push("clear readers.crowd desk-invalid");
          crowdSent = null;
        }

        if (!crowded && visible > 0 && due(fewSent, now)) {
          const owners = seen.flatMap(({ owner }) =>
            owner === null ? [] : [owner]
          );

          expected.push(
            ...["desk-invalid", ...new Set(owners)].map(
              (name) => `fire readers.stuck ${name}`
            )
          );
          fewSent = now;
        }

        if (recovered && fewSent !== null) {
          expected.push("clear readers.stuck desk-invalid");
          fewSent = null;
        }

        expect(
          sent
            .flatMap(({ key, recipients, text }) =>
              recipients.map(
                (name) =>
                  `${text.startsWith("🚨") ? "fire" : "clear"} ${key} ${name}`
              )
            )
            .toSorted()
        ).toEqual(expected.toSorted());

        for (const { key, text } of sent) {
          expect(text.includes("What to do:")).toBe(
            key === "readers.stuck" && text.startsWith("🚨")
          );

          if (key === "readers.crowd" && text.startsWith("🚨")) {
            expect(text).toContain(`${step.stuck} live Pi readers`);
            expect(text.match(/reader-\d+(?= on host-)/gu)).toEqual(
              seen
                .toReversed()
                .slice(0, 5)
                .map(({ name }) => name)
            );
          }
        }
      }
    }),
  { arbitrary: { runs: 200 } }
);
