import { it } from "@effect/vitest";
import { Arbitrary, Match, Schema } from "effect";
import { expect } from "vitest";

import { deployOutcome } from "../../../stacks/nest/ship-observation.ts";

const planted = ["PLANTED", "PRIVATE", "MARKER", "7f3a"].join("-");

const Unit = Schema.Literals([
  "rat-king-celld.service",
  "rat-king-seaweedfs.service",
  "rat-king-storage-grow.service",
  `rat-king-${planted}.service`,
  "rat-king-unlisted-b.service",
]);

const Cause = Schema.Literals([
  "unit text",
  "restartOn fingerprints",
  "unit text, daemon reload",
  `unit text, ${planted}`,
]);

const Restart = Schema.Struct({
  cause: Cause,
  observed: Schema.NullOr(Schema.Boolean),
  unit: Unit,
});

const Input = Schema.Struct({
  celld: Schema.NullOr(Schema.Boolean),
  code: Schema.Literals([0, 1]),
  restarts: Schema.Array(Restart).check(Schema.isMaxLength(4)),
});

const knownUnits = new Set([
  "rat-king-celld.service",
  "rat-king-seaweedfs.service",
  "rat-king-storage-grow.service",
]);

const knownCauses = new Set([
  "unit text",
  "restartOn fingerprints",
  "daemon reload",
]);

const rawKey = ({ cause, unit }: { cause: string; unit: string }) =>
  JSON.stringify([unit, cause]);

const labelOf = (unit: string, cause: string) => {
  const causes = [
    ...new Set(
      cause
        .split(", ")
        .map((part) => (knownCauses.has(part) ? part : "other cause"))
    ),
  ].join(", ");

  return `${knownUnits.has(unit) ? unit : "other unit"}: ${causes}`;
};

it.prop(
  "the receipt names only restarts it observed, lists other requests as requested but not observed, and builds every word from closed sets so planted text never appears",
  { input: Arbitrary.schema(Input) },
  ({ input }) => {
    const events = [
      ...input.restarts.flatMap(({ cause, observed, unit }) => [
        {
          cause,
          durationSeconds: 0,
          phase: "requested" as const,
          restarted: null,
          unit,
        },
        {
          cause,
          durationSeconds: 0,
          phase: "completed" as const,
          restarted: observed,
          unit,
        },
      ]),
      {
        durationSeconds: 0,
        observation: {
          durationSeconds: input.celld === true ? 7 : 0,
          restarted: input.celld,
        },
        phase: "completed" as const,
        restarted: null,
      },
    ];

    const outcome = deployOutcome(input.code, events);
    const reason = outcome.restartReason ?? null;

    const restarted = [
      ...new Set(
        input.restarts
          .filter(({ observed }) => observed === true)
          .map(({ cause, unit }) => labelOf(unit, cause))
      ),
    ];

    const pending = [
      ...new Set(
        input.restarts
          .filter(
            (restart, index, all) =>
              all.findIndex((other) => rawKey(other) === rawKey(restart)) ===
                index &&
              all.filter((other) => rawKey(other) === rawKey(restart)).length >
                all.filter(
                  (other) =>
                    rawKey(other) === rawKey(restart) && other.observed === true
                ).length
          )
          .map(({ cause, unit }) => labelOf(unit, cause))
      ),
    ];

    const tail =
      pending.length === 0
        ? ""
        : `; requested, not observed: ${pending.join("; ")}`;

    const expected = Match.value(input.celld).pipe(
      Match.when(null, () => null),
      Match.when(
        true,
        () =>
          `celld restarted; ${restarted.length === 0 ? "cause not recorded" : restarted.join("; ")}${tail}`
      ),
      Match.orElse(() => `celld unchanged; not restarted${tail}`)
    );

    expect(outcome.celldRestarted).toBe(input.celld);
    expect(reason).toBe(expected);
    expect(reason ?? "").not.toContain(planted);
  }
);

const pair = (unit: string, restarted: boolean) => [
  {
    cause: "unit text",
    durationSeconds: 0,
    phase: "requested" as const,
    restarted: null,
    unit,
  },
  {
    cause: "unit text",
    durationSeconds: 0,
    phase: "completed" as const,
    restarted,
    unit,
  },
];

it("an observed restart of one unlisted unit never hides an unobserved request for a different unlisted unit with the same cause", () => {
  const outcome = deployOutcome(0, [
    ...pair("rat-king-unlisted-a.service", true),
    ...pair("rat-king-unlisted-b.service", false),
    {
      durationSeconds: 0,
      observation: { durationSeconds: 7, restarted: true },
      phase: "completed",
      restarted: null,
    },
  ]);

  expect(outcome.restartReason).toBe(
    "celld restarted; other unit: unit text; requested, not observed: other unit: unit text"
  );
});

it("a unit and cause requested twice but observed once still lists the unobserved request", () => {
  const outcome = deployOutcome(0, [
    ...pair("rat-king-seaweedfs.service", true),
    ...pair("rat-king-seaweedfs.service", false),
    {
      durationSeconds: 0,
      observation: { durationSeconds: 7, restarted: true },
      phase: "completed",
      restarted: null,
    },
  ]);

  expect(outcome.restartReason).toBe(
    "celld restarted; rat-king-seaweedfs.service: unit text; requested, not observed: rat-king-seaweedfs.service: unit text"
  );
});
