import { it } from "@effect/vitest";
import { MailboxClientError } from "@rat-king/mailbox-client";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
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
  RECHECK_MS,
  runProof,
  StepFailed,
  unreachableCause,
} from "../src/client-proof.ts";
import type {
  ProofClassValue,
  ProofStepValue,
  ProofTrace,
} from "../src/client-proof.ts";
import { IssuerError } from "../src/issuer.ts";
import { Queued } from "../src/queued.ts";
import { NotDelivered } from "../src/ratking.ts";

type OutcomeValue = "ok" | "defect" | ProofClassValue;

const Plan = Schema.Struct({
  cause: Schema.Literals(["plain", "unreachable"]),
  cleanup: Schema.Literals(["ok", "proof", "defect"]),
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
  kind: Schema.Literals(["proof", "build", "mailbox-unavailable", "defect"]),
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
  | "recheck"
  | "mint"
  | "lease"
  | "exchange"
  | "outage"
  | "release"
  | "retire";

const fakeSteps = (plan: PlanValue, calls: Called[]) => {
  const step = (name: Called, outcome: () => OutcomeValue) =>
    Effect.suspend(() => {
      calls.push(name);

      const result = outcome();

      if (result === "defect") {
        return Effect.die(new Error(`${name} threw`));
      }

      return result === "ok"
        ? Effect.void
        : Effect.fail(
            new StepFailed({
              class: result,
              detail: `${name} ${result}`,
              unreachable: plan.cause === "unreachable",
            })
          );
    });

  return Layer.succeed(
    ProofSteps,
    ProofSteps.of({
      exchange: step("exchange", () => outcomeOf(plan, "exchange")),
      health: step("health", () => outcomeOf(plan, "health")),
      importGraphs: step("import", () => outcomeOf(plan, "import")),
      lease: step("lease", () => outcomeOf(plan, "lease")),
      mint: step("mint", () => outcomeOf(plan, "mint")),
      outage: step("outage", () => outcomeOf(plan, "outage")),
      recheck: step("recheck", () =>
        plan.recheck === "up" ? "ok" : "mailbox-unavailable"
      ),
      release: step("release", () => outcomeOf(plan, "release")),
      retire: step("retire", () => outcomeOf(plan, "retire")),
    })
  );
};

const order: readonly Exclude<Called, "health" | "recheck">[] = [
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
  const steps: readonly Exclude<Called, "recheck">[] =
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

    let kind: ProofClassValue = outcome === "defect" ? "proof" : outcome;

    if (kind === "proof" && step !== "import" && step !== "health") {
      if (outcome === "proof" && plan.cause === "unreachable") {
        kind = "mailbox-unavailable";
      } else {
        calls.push("recheck");

        if (plan.recheck === "down") {
          kind = "mailbox-unavailable";
        }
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
    "runs steps in order, stops at the first failure or defect, retires minted names once, and classes an unreachable cause or a failed authenticated recheck as mailbox-unavailable",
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
    "a step that hangs fails at the full budget, skips the health recheck it has no time for, and cleanup still runs, bounded by its own grace",
    () =>
      Effect.gen(function* budget() {
        const calls: string[] = [];

        const steps = Layer.succeed(
          ProofSteps,
          ProofSteps.of({
            exchange: Effect.never,
            health: Effect.sync(() => {
              calls.push("health");
            }),
            importGraphs: Effect.void,
            lease: Effect.void,
            mint: Effect.void,
            outage: Effect.void,
            recheck: Effect.sync(() => {
              calls.push("recheck");
            }),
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
        expect(calls).toEqual(["health", "retire"]);
        expect(verdict.cleanup).toEqual({
          detail: `${CLEANUP_GRACE_MS / 1000} s cleanup grace exceeded`,
          ok: false,
        });
      })
  );

  it.effect.prop(
    "an interrupt during any step from mint on retires the names once more; before mint it retires nothing",
    [
      Schema.Literals([
        "import",
        "health",
        "mint",
        "lease",
        "exchange",
        "outage",
        "release",
        "retire",
      ]),
    ],
    ([hangAt]) =>
      Effect.gen(function* interrupted() {
        const calls: Called[] = [];
        const started = yield* Deferred.make<boolean>();
        let retires = 0;

        const step = (name: Called) =>
          Effect.suspend(() => {
            calls.push(name);

            if (name === "retire") {
              retires += 1;
            }

            return name === hangAt && (name !== "retire" || retires === 1)
              ? Deferred.succeed(started, true).pipe(
                  Effect.andThen(Effect.never)
                )
              : Effect.void;
          });

        const steps = Layer.succeed(
          ProofSteps,
          ProofSteps.of({
            exchange: step("exchange"),
            health: step("health"),
            importGraphs: step("import"),
            lease: step("lease"),
            mint: step("mint"),
            outage: step("outage"),
            recheck: step("recheck"),
            release: step("release"),
            retire: step("retire"),
          })
        );

        const trace: ProofTrace = {};

        const fiber = yield* runProof("full", undefined, trace).pipe(
          Effect.provide(steps),
          Effect.forkChild
        );

        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);

        const owes = !["import", "health"].includes(hangAt);
        const hangs = calls.filter((name) => name !== "retire");

        expect(hangs.at(-1)).toBe(hangAt === "retire" ? "release" : hangAt);
        let owed = 0;

        if (owes) {
          owed = hangAt === "retire" ? 2 : 1;
        }

        expect(retires).toBe(owed);
        expect(trace.step).toBe(hangAt);
        expect(trace.cleanup).toEqual(owes ? { ok: true } : undefined);
      })
  );

  it.effect("cleanup after an interrupt is bounded by its grace", () =>
    Effect.gen(function* boundedInterrupt() {
      const started = yield* Deferred.make<boolean>();

      const steps = Layer.succeed(
        ProofSteps,
        ProofSteps.of({
          exchange: Effect.void,
          health: Effect.void,
          importGraphs: Effect.void,
          lease: Deferred.succeed(started, true).pipe(
            Effect.andThen(Effect.never)
          ),
          mint: Effect.void,
          outage: Effect.void,
          recheck: Effect.void,
          release: Effect.void,
          retire: Effect.never,
        })
      );

      const trace: ProofTrace = {};

      const fiber = yield* runProof("full", undefined, trace).pipe(
        Effect.provide(steps),
        Effect.forkChild
      );

      yield* Deferred.await(started);

      const stopping = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);

      yield* TestClock.adjust(CLEANUP_GRACE_MS);
      yield* Fiber.join(stopping);

      expect(trace.cleanup).toEqual({
        detail: `${CLEANUP_GRACE_MS / 1000} s cleanup grace exceeded after an interrupt`,
        ok: false,
      });
    })
  );

  it.effect(
    "a late proof failure still rechecks the mailbox while the budget has room for it",
    () =>
      Effect.gen(function* recheck() {
        let reads = 0;

        const steps = Layer.succeed(
          ProofSteps,
          ProofSteps.of({
            exchange: Effect.sleep(budgetFor("full") - RECHECK_MS).pipe(
              Effect.andThen(
                Effect.fail(new StepFailed({ class: "proof", detail: "late" }))
              )
            ),
            health: Effect.void,
            importGraphs: Effect.void,
            lease: Effect.void,
            mint: Effect.void,
            outage: Effect.void,
            recheck: Effect.suspend(() => {
              reads += 1;

              return Effect.fail(
                new StepFailed({
                  class: "mailbox-unavailable",
                  detail: "down",
                })
              );
            }),
            release: Effect.void,
            retire: Effect.void,
          })
        );

        const fiber = yield* runProof("full").pipe(
          Effect.provide(steps),
          Effect.forkChild
        );

        yield* TestClock.adjust(budgetFor("full"));

        const verdict = yield* Fiber.join(fiber);

        expect(reads).toBe(1);
        expect(verdict.failure?.class).toBe("mailbox-unavailable");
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
    "a cause that never reached the issuer, auth or mailbox is unreachable; a refusal from a reachable service is not",
    [
      Schema.Literals([
        "issuer-down",
        "issuer-5xx",
        "uncertain",
        "queued",
        "connection",
        "issuer-refused",
        "rejected",
        "bad-identity",
      ]),
    ],
    ([kind]) => {
      const errors = {
        "bad-identity": new IssuerError({
          reason: "Identity secret is malformed",
        }),
        connection: new MailboxClientError({
          error: "MailboxUnavailable",
          reason: "Mailbox connection failed",
        }),
        "issuer-5xx": new IssuerError({
          reason:
            "Issuer refused identity.ensure (HTTP 503; MailboxUnavailable)",
        }),
        "issuer-down": new IssuerError({
          reason: "Issuer service is unreachable",
        }),
        "issuer-refused": new IssuerError({
          reason: "Issuer refused identity.ensure (HTTP 409; Conflict)",
        }),
        queued: new Queued({
          code: "Queued",
          deliverBy: "2026-12-19T00:00:00.000Z",
          id: "x",
          outbox: 1,
          reason: "x",
          to: "x",
        }),
        rejected: new NotDelivered({
          code: "Rejected",
          reason: "Conflict (409): x",
        }),
        uncertain: new NotDelivered({ code: "Uncertain", reason: "x" }),
      } as const;

      expect(unreachableCause(errors[kind])).toBe(
        !["issuer-refused", "rejected", "bad-identity"].includes(kind)
      );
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
