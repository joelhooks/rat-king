import { it } from "@effect/vitest";
import { Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";

import {
  CLEANUP_GRACE_MS,
  clipDetail,
  DETAIL_MAX_BYTES,
  budgetFor,
  HEAP_GROWTH_LIMIT_BYTES,
  outageFailure,
  ProofMode,
  ProofSteps,
  runProof,
  StepFailed,
} from "../src/client-proof.ts";
import type { ProofClassValue, ProofStepValue } from "../src/client-proof.ts";

type OutcomeValue = "ok" | ProofClassValue;

const Plan = Schema.Struct({
  cleanup: Schema.Literals(["ok", "proof"]),
  failAt: Schema.Literals([
    "none",
    "import",
    "health",
    "mint",
    "lease",
    "exchange",
    "outage",
    "release",
    "retire",
  ]),
  kind: Schema.Literals(["proof", "build", "mailbox-unavailable"]),
  recheck: Schema.Literals(["up", "down"]),
});

type PlanValue = typeof Plan.Type;

const outcomeOf = (plan: PlanValue, step: Called): OutcomeValue => {
  if (plan.failAt === step) {
    return plan.kind;
  }

  return step === "retire" && plan.failAt !== "none" ? plan.cleanup : "ok";
};

type Called =
  | "import"
  | "health"
  | "mint"
  | "lease"
  | "exchange"
  | "outage"
  | "release"
  | "retire";

const fakeSteps = (plan: PlanValue, calls: Called[]) => {
  let healthReads = 0;

  const step = (name: Called, outcome: () => OutcomeValue) =>
    Effect.suspend(() => {
      calls.push(name);

      const result = outcome();

      return result === "ok"
        ? Effect.void
        : Effect.fail(
            new StepFailed({ class: result, detail: `${name} ${result}` })
          );
    });

  return Layer.succeed(
    ProofSteps,
    ProofSteps.of({
      exchange: step("exchange", () => outcomeOf(plan, "exchange")),
      health: step("health", () => {
        healthReads += 1;

        if (healthReads === 1) {
          return outcomeOf(plan, "health");
        }

        return plan.recheck === "up" ? "ok" : "mailbox-unavailable";
      }),
      importGraphs: step("import", () => outcomeOf(plan, "import")),
      lease: step("lease", () => outcomeOf(plan, "lease")),
      mint: step("mint", () => outcomeOf(plan, "mint")),
      outage: step("outage", () => outcomeOf(plan, "outage")),
      release: step("release", () => outcomeOf(plan, "release")),
      retire: step("retire", () => outcomeOf(plan, "retire")),
    })
  );
};

const order: readonly Exclude<Called, "health">[] = [
  "mint",
  "lease",
  "exchange",
  "outage",
  "release",
  "retire",
];

const cleaned = new Set<ProofStepValue>([
  "mint",
  "lease",
  "exchange",
  "outage",
  "release",
]);

interface Expected {
  readonly calls: readonly Called[];
  readonly records: readonly ProofStepValue[];
  readonly failure?: {
    readonly class: ProofClassValue;
    readonly step: ProofStepValue;
  };
  readonly cleanup?: boolean;
}

const expected = (plan: PlanValue, mode: typeof ProofMode.Type): Expected => {
  const steps: readonly Called[] =
    mode === "smoke" ? ["import"] : ["import", "health", ...order];

  const calls: Called[] = [];
  const records: ProofStepValue[] = [];

  for (const step of steps) {
    calls.push(step);
    records.push(step);

    const outcome = outcomeOf(plan, step);

    if (outcome === "ok") {
      continue;
    }

    let kind: ProofClassValue = outcome;

    if (outcome === "proof" && step !== "import" && step !== "health") {
      calls.push("health");

      if (plan.recheck === "down") {
        kind = "mailbox-unavailable";
      }
    }

    if (!cleaned.has(step)) {
      return { calls, failure: { class: kind, step }, records };
    }

    calls.push("retire");
    records.push("cleanup");

    return {
      calls,
      cleanup: plan.cleanup === "ok",
      failure: { class: kind, step },
      records,
    };
  }

  return { calls, records };
};

describe("client-proof step machine", () => {
  it.effect.prop(
    "runs steps in order, stops at the first failure, retires minted names once, and classes the failure",
    [Plan, ProofMode],
    ([plan, mode]) =>
      Effect.gen(function* proof() {
        const calls: Called[] = [];

        const verdict = yield* runProof(mode).pipe(
          Effect.provide(fakeSteps(plan, calls))
        );

        const model = expected(plan, mode);

        expect(calls).toEqual(model.calls);
        expect(verdict.steps.map((record) => record.step)).toEqual(
          model.records
        );
        expect(verdict.verdict).toBe(
          model.failure === undefined ? "ok" : "fail"
        );
        expect(
          verdict.failure === undefined
            ? undefined
            : {
                class: verdict.failure.class,
                step: verdict.failure.step,
              }
        ).toEqual(model.failure);
        expect(verdict.cleanup?.ok).toBe(model.cleanup);
      }),
    { arbitrary: { runs: 300 } }
  );

  it.effect(
    "a step that hangs fails at the full budget and cleanup still runs, bounded by its own grace",
    () =>
      Effect.gen(function* budget() {
        const calls: string[] = [];

        const steps = Layer.succeed(
          ProofSteps,
          ProofSteps.of({
            exchange: Effect.never,
            health: Effect.void,
            importGraphs: Effect.void,
            lease: Effect.void,
            mint: Effect.void,
            outage: Effect.void,
            release: Effect.void,
            retire: Effect.sync(() => {
              calls.push("retire");
            }).pipe(Effect.andThen(Effect.never)),
          })
        );

        const fiber = yield* runProof("full").pipe(
          Effect.provide(steps),
          Effect.forkChild
        );

        yield* TestClock.adjust(budgetFor("full"));
        yield* TestClock.adjust(CLEANUP_GRACE_MS);

        const verdict = yield* Fiber.join(fiber);

        expect(verdict.verdict).toBe("fail");
        expect(verdict.failure).toMatchObject({
          class: "proof",
          detail: "180 s proof budget exceeded",
          step: "exchange",
        });
        expect(calls).toEqual(["retire"]);
        expect(verdict.cleanup).toEqual({
          detail: "180 s proof budget exceeded",
          ok: false,
        });
      })
  );

  it.prop(
    "the outage check fails exactly when heap retained after reconnect grows past the limit",
    [
      Schema.Int.check(Schema.isBetween({ maximum: 4e9, minimum: 0 })),
      Schema.Int.check(Schema.isBetween({ maximum: 4e9, minimum: 0 })),
      Schema.Int.check(Schema.isBetween({ maximum: 2e8, minimum: -2e8 })),
    ],
    ([start, mid, growth]) => {
      const failed = outageFailure({ after: start + growth, mid, start });

      expect(failed === undefined).toBe(growth <= HEAP_GROWTH_LIMIT_BYTES);
    }
  );

  it.prop(
    "failure detail is one line of at most 300 UTF-8 bytes",
    [Schema.String],
    ([text]) => {
      const clipped = clipDetail(text);

      expect(new TextEncoder().encode(clipped).length).toBeLessThanOrEqual(
        DETAIL_MAX_BYTES
      );
      expect(clipped).not.toMatch(/[\r\n]/u);
    }
  );
});
