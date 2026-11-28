import { it } from "@effect/vitest";
import { emptyBooks } from "@rat-king/remembers";
import { judgeStep, observerStep } from "@rat-king/remembers/steps";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import {
  buildPlan,
  decodeSafeResult,
  safeWorkerReport,
  validateSubmission,
} from "../src/plans.ts";
import { admission, awaitAdmission } from "../src/scheduler.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const key = (i: number) => ({
  conversation: `conversation-${i}`,
  first_chunk: `first-${i}`,
  last_chunk: `last-${i}`,
});

const result = (i: number) => ({
  books: emptyBooks(),
  candidates: [],
  key: key(i),
});

const observer = (i: number) => observerStep(key(i), `Observe ${i}`, "result");

it.effect.prop(
  "a bounded observer submission retains the exact requested slice endpoints",
  [n],
  ([i]) =>
    Effect.gen(function* observerEndpoints() {
      const plan = buildPlan(observer(i));

      const decoded = yield* validateSubmission({
        plan,
        runId: `fixture-${i}`,
      });

      expect(decoded.plan.machine.states.work.meta.step).toMatchObject({
        ephemeral: {
          input: {
            conversation: `conversation-${i}`,
            first: `first-${i}`,
            last: `last-${i}`,
          },
        },
      });
    })
);

it.effect.prop(
  "an observer cannot smuggle an extra input field through a valid plan",
  [n],
  ([i]) =>
    Effect.gen(function* inputRestriction() {
      const step = observer(i);
      const input = { ...step.ephemeral.input, extra: `hidden-${i}` };

      const plan = buildPlan({
        ...step,
        ephemeral: { ...step.ephemeral, input },
      });

      const refused = yield* validateSubmission({
        plan,
        runId: `fixture-${i}`,
      }).pipe(Effect.result);

      expect(refused).toMatchObject({
        failure: { code: "unsafe_plan", operation: "submit" },
      });
    })
);

it.effect.prop(
  "submission rejects any increase in the authorized agent count",
  [n],
  ([i]) =>
    Effect.gen(function* boundedPlan() {
      const plan = buildPlan(observer(i));

      const refused = yield* validateSubmission({
        plan: { ...plan, envelope: { ...plan.envelope, maxAgents: i + 1 } },
        runId: `fixture-${i}`,
      }).pipe(Effect.result);

      expect(refused).toMatchObject({ failure: { code: "unsafe_plan" } });
    })
);

it.effect.prop(
  "judge jobs may read the observed document but not a different named document",
  [n],
  ([i]) =>
    Effect.gen(function* observerOnly() {
      const plan = buildPlan(
        judgeStep(`other-${i}`, "Judge this claim", "result")
      );

      const refused = yield* validateSubmission({
        plan,
        runId: `fixture-${i}`,
      }).pipe(Effect.result);

      expect(refused).toMatchObject({ failure: { code: "unsafe_plan" } });
    })
);

it.effect.prop(
  "judge jobs retain the already verified observation when submitted",
  [n],
  ([i]) =>
    Effect.gen(function* carryObservation() {
      const observed = result(i);
      const plan = buildPlan(judgeStep("observed", `Review ${i}`, "result"));

      const decoded = yield* validateSubmission({
        docs: { observed },
        plan,
        runId: `fixture-${i}`,
      });

      expect(decoded.docs?.observed).toEqual(observed);
    })
);

it.effect.prop(
  "an extra job transition cannot be introduced in otherwise valid work",
  [n],
  ([i]) =>
    Effect.gen(function* boundedTransition() {
      const plan = buildPlan(observer(i));
      const { machine } = plan;
      const { states } = machine;

      const refused = yield* validateSubmission({
        plan: {
          ...plan,
          machine: {
            ...machine,
            states: {
              ...states,
              work: {
                ...states.work,
                on: { ...states.work.on, [`again-${i}`]: { target: "work" } },
              },
            },
          },
        },
        runId: `fixture-${i}`,
      }).pipe(Effect.result);

      expect(refused).toMatchObject({ failure: { code: "unsafe_plan" } });
    })
);

it.effect.prop(
  "result admission rejects added fields even inside otherwise valid slice keys",
  [n],
  ([i]) =>
    Effect.gen(function* nestedResult() {
      const observed = result(i);

      const refused = yield* decodeSafeResult({
        ...observed,
        key: { ...observed.key, raw: `unused-${i}` },
      }).pipe(Effect.result);

      expect(refused).toMatchObject({
        failure: { code: "unsafe_result", operation: "worker" },
      });
    })
);

it.effect.prop(
  "a valid result mixed with an unapproved document still fails the report",
  [n],
  ([i]) =>
    Effect.gen(function* unexpectedDocument() {
      const observed = result(i);

      const refused = yield* safeWorkerReport({
        docs: { [`extra-${i}`]: observed, result: observed },
        runId: `fixture-${i}`,
        status: "done",
      }).pipe(Effect.result);

      expect(refused).toMatchObject({ failure: { code: "unsafe_document" } });
    })
);

it.effect.prop(
  "malformed allowed documents are result errors, not silently dropped",
  [n, Schema.Literals(["observed", "result"])],
  ([i, name]) =>
    Effect.gen(function* malformedDocument() {
      const refused = yield* safeWorkerReport({
        docs: { [name]: { ...result(i), candidates: -i } },
        runId: `fixture-${i}`,
        status: "done",
      }).pipe(Effect.result);

      expect(refused).toMatchObject({ failure: { code: "unsafe_result" } });
    })
);

it.effect.prop(
  "the worker may carry distinct observed and final results under their own names",
  [n],
  ([i]) =>
    Effect.gen(function* namedDocuments() {
      const docs = { observed: result(i), result: result(i + 1) };
      expect(
        (yield* safeWorkerReport({
          docs,
          runId: `fixture-${i}`,
          status: "done",
        })).docs
      ).toEqual(docs);
    })
);

it.effect.prop(
  "invalid load thresholds are refused before measuring machine load",
  [n, Schema.Literals(["negative", "nan", "infinite"])],
  ([i, kind]) =>
    Effect.gen(function* invalidThreshold() {
      const threshold = { infinite: Infinity, nan: Number.NaN, negative: -i }[
        kind
      ];

      const refused = yield* awaitAdmission({
        load: () => Effect.die("Load probe must not start"),
        threshold,
      }).pipe(Effect.result);

      expect(refused).toMatchObject({ failure: { code: "threshold" } });
    })
);

it.prop(
  "a failed load measurement never permits work outside the protected window",
  [n, Schema.Literals(["nan", "infinite"])],
  ([day, kind]) => {
    expect(
      admission({
        load: kind === "nan" ? Number.NaN : -Infinity,
        now: day * 86_400_000,
        threshold: 40,
      })
    ).toBe("load");
  }
);

it.prop(
  "the protected window repeats on later days rather than applying only at the epoch",
  [n, n],
  ([day, load]) => {
    expect(
      admission({ load, now: day * 86_400_000 + 590 * 60_000, threshold: 40 })
    ).toBe("window");
  }
);
