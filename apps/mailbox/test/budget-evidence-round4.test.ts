import { it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";
import { expect } from "vitest";

import {
  durableGithubBudget,
  githubBudget,
} from "../../../stacks/nest/ship-github-budget.ts";

const int = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const epoch = int(1_000_000, 2_000_000);

const fresh = durableGithubBudget("/fixture/budget").pipe(
  Effect.provideService(
    FileSystem.FileSystem,
    FileSystem.makeNoop({ exists: () => Effect.succeed(false) })
  ),
  Effect.provide(Path.layer)
);

it.prop(
  "clock regression does not backdate requests admitted after a newer charge",
  [epoch, int(1, 100_000)],
  ([now, back]) => {
    const ledger = [now];
    const charge = githubBudget(ledger);

    expect(charge(now - back)).toBe(true);
    expect(ledger).toEqual([now, now]);
  }
);

it.effect.prop(
  "remaining-quota evidence above the reserve threshold does not stop local charges",
  [epoch, int(4, 100)],
  ([now, remaining]) =>
    Effect.gen(function* reserveThreshold() {
      const budget = yield* fresh;
      expect(budget.observe(now, remaining, now + 30_000)).toBe(false);
      expect(budget.charge(now)).toBe(true);
    })
);

it.effect.prop(
  "invalid remaining quota is ignored rather than interpreted as an exhausted budget",
  [epoch, Schema.Literals(["NaN", "Infinity", "2.5"])],
  ([now, remaining]) =>
    Effect.gen(function* invalidQuota() {
      const budget = yield* fresh;
      expect(budget.observe(now, Number(remaining), now + 30_000)).toBe(false);
      expect(budget.charge(now)).toBe(true);
    })
);

it.effect.prop(
  "invalid or expired reset evidence blocks for five minutes",
  [epoch, int(0, 10_000)],
  ([now, elapsed]) =>
    Effect.gen(function* fallbackReset() {
      const budget = yield* fresh;
      expect(budget.observe(now, 3, now - elapsed)).toBe(true);
      expect(budget.charge(now + 299_999)).toBe(false);
      expect(budget.charge(now + 300_000)).toBe(true);
    })
);

it.effect.prop(
  "a far-future reset cannot block charges for more than one hour",
  [epoch, int(1, 1_000_000)],
  ([now, extra]) =>
    Effect.gen(function* resetCeiling() {
      const budget = yield* fresh;
      expect(budget.observe(now, 3, now + 3_600_000 + extra)).toBe(true);
      expect(budget.charge(now + 3_599_999)).toBe(false);
      expect(budget.charge(now + 3_600_000)).toBe(true);
    })
);

it.effect.prop(
  "later evidence with an earlier reset cannot shorten an active block",
  [epoch, int(3, 10_000)],
  ([now, wait]) =>
    Effect.gen(function* monotoneBlock() {
      const budget = yield* fresh;
      expect(budget.observe(now, 3, now + wait)).toBe(true);
      expect(budget.observe(now + 1, 2, now + wait - 1)).toBe(false);
      expect(budget.charge(now + wait - 1)).toBe(false);
      expect(budget.charge(now + wait)).toBe(true);
    })
);
