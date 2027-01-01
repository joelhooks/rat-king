import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { MINUTE } from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import { integer } from "../../../packages/alchemy-nest/test/nest-rule-generators.ts";
import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { nameLookup } from "../../../stacks/nest/alarm-name-lookup.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

const Check = Schema.Struct({
  known: integer(0, 30),
  listed: integer(0, 30),
  minutes: Schema.Literals([1, 1, 1, 1, 4, 5, 59, 60]),
  silent: Schema.Literals([false, false, false, true]),
});

const nameOf = (index: number) => `reader-${index}`;

const didOf = (name: string) => `did:web:${name}.invalid`;

interface Asked {
  readonly at: number;
  readonly failed: boolean;
  readonly found: boolean;
}

it.effect.prop(
  "at most eight names are looked up in one check, longest unasked first; one that wasn't found waits five minutes for its next turn and one that was found an hour, both survive a server that doesn't answer, only names still missing are returned, one that stopped missing is forgotten after the same time, and each check counts once the missing names that have no address because their last lookup failed",
  {
    checks: Schema.NonEmptyArray(Check).check(Schema.isMaxLength(20)),
    crowd: integer(1, 30),
  },
  ({ checks, crowd }) =>
    Effect.gen(function* proof() {
      const lookup = yield* nameLookup;
      const template = yield* document(yield* identity("did:web:a.invalid"));
      const model = new Map<string, Asked>();

      const times = checks.map(
        (_, index) =>
          checks
            .slice(0, index + 1)
            .reduce((total, { minutes }) => total + minutes, 0) * MINUTE
      );

      for (const [turn, { known, listed, silent }] of checks.entries()) {
        const now = times[turn] ?? 0;
        yield* TestClock.setTime(now);
        const asked: string[] = [];

        const missing = Array.from({ length: crowd }, (_, index) => index)
          .filter((index) => index !== listed)
          .map(nameOf);

        const found = yield* lookup.resolve(missing, (name) => {
          asked.push(name);

          if (silent) {
            return Effect.fail(new FleetError({ reason: "Unavailable" }));
          }

          return Effect.succeed(
            Number(name.slice(7)) < known
              ? { did: didOf(name), document: template, name }
              : null
          );
        });

        const due = (name: string) => {
          const last = model.get(name);

          return (
            last === undefined ||
            now - last.at >= (last.found ? 60 : 5) * MINUTE
          );
        };

        const waiting = missing.filter(due);

        for (const name of [...model.keys()].filter(due)) {
          if (!missing.includes(name)) {
            model.delete(name);
          }
        }

        const ages = (names: readonly string[]) =>
          names.map((name) => model.get(name)?.at ?? 0);

        expect(asked).toHaveLength(Math.min(8, waiting.length));
        expect(new Set(asked).size).toBe(asked.length);
        expect(waiting).toEqual(expect.arrayContaining(asked));

        expect(Math.max(0, ...ages(asked))).toBeLessThanOrEqual(
          Math.min(
            Number.POSITIVE_INFINITY,
            ...ages(waiting.filter((name) => !asked.includes(name)))
          )
        );

        for (const name of asked) {
          model.set(name, {
            at: now,
            failed: silent,
            found: silent
              ? (model.get(name)?.found ?? false)
              : Number(name.slice(7)) < known,
          });
        }

        const expected = missing.filter(
          (name) => model.get(name)?.found === true
        );

        expect(found.map(({ name }) => name)).toEqual(expected);

        const looked = missing.flatMap((name) => model.get(name) ?? []);

        const failed = looked.filter((item) => item.failed && !item.found);

        expect(yield* lookup.takeGap).toEqual(
          failed.length === 0
            ? null
            : { failed: failed.length, kinds: ["unknown"], of: looked.length }
        );
        expect(yield* lookup.takeGap).toBeNull();
      }
    }),
  { arbitrary: { runs: 500 } }
);
