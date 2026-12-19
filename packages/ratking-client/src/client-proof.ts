/* oxlint-disable eslint/max-classes-per-file -- The proof's port and its typed failure share one contract. */
import { Clock, Context, Effect, Predicate, Result, Schema } from "effect";
import { createMachine, initialTransition, transition } from "xstate";

import { clipDetail } from "./clip-detail.ts";

export { clipDetail, DETAIL_MAX_BYTES } from "./clip-detail.ts";

export const PROOF_BUDGET_MS = 90_000;

export const CLEANUP_GRACE_MS = 15_000;

export const EXCHANGE_MS = 30_000;

export const OUTAGE_MS = 60_000;

export const RECONNECT_MS = 30_000;

export const RECHECK_MS = 10_000;

export const HEAP_GROWTH_LIMIT_BYTES = 50 * 1024 * 1024;

export const ProofClass = Schema.Literals([
  "build",
  "proof",
  "mailbox-unavailable",
]);

export type ProofClassValue = typeof ProofClass.Type;

export const ProofStep = Schema.Literals([
  "import",
  "health",
  "mint",
  "lease",
  "exchange",
  "outage",
  "release",
  "retire",
  "cleanup",
]);

export type ProofStepValue = typeof ProofStep.Type;

export const ProofMode = Schema.Literals(["full", "smoke"]);

export type ProofModeValue = typeof ProofMode.Type;

export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  class: ProofClass,
  detail: Schema.String,
  unreachable: Schema.optionalKey(Schema.Boolean),
}) {}

const UNREACHABLE =
  /\bunreachable\b|connection failed|MailboxUnavailable|\bHTTP 5\d\d\b|\(5\d\d\)/iu;

export const unreachableDetail = (detail: string) => UNREACHABLE.test(detail);

const Unreachable = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Queued") }),
  Schema.Struct({
    _tag: Schema.Literal("NotDelivered"),
    code: Schema.Literal("Uncertain"),
  }),
  Schema.Struct({
    _tag: Schema.Literal("MailboxClientError"),
    error: Schema.Literal("MailboxUnavailable"),
  }),
]);

const Reasoned = Schema.Struct({ reason: Schema.String });

export const unreachableCause = (error: { readonly _tag: string }) =>
  Schema.is(Unreachable)(error) ||
  (Schema.is(Reasoned)(error) && unreachableDetail(error.reason));

export class ProofSteps extends Context.Service<
  ProofSteps,
  {
    readonly importGraphs: Effect.Effect<void, StepFailed>;
    readonly health: Effect.Effect<void, StepFailed>;
    readonly recheck: Effect.Effect<void, StepFailed>;
    readonly mint: Effect.Effect<void, StepFailed>;
    readonly lease: Effect.Effect<void, StepFailed>;
    readonly exchange: Effect.Effect<void, StepFailed>;
    readonly outage: Effect.Effect<void, StepFailed>;
    readonly release: Effect.Effect<void, StepFailed>;
    readonly retire: Effect.Effect<void, StepFailed>;
  }
>()("ratking-client/ProofSteps") {}

export const StepRecord = Schema.Struct({
  ms: Schema.Int,
  ok: Schema.Boolean,
  step: ProofStep,
});

export const ProofFailure = Schema.Struct({
  class: ProofClass,
  detail: Schema.String,
  step: ProofStep,
});

export const ProofVerdict = Schema.Struct({
  cleanup: Schema.optionalKey(
    Schema.Struct({
      detail: Schema.optionalKey(Schema.String),
      ok: Schema.Boolean,
    })
  ),
  failure: Schema.optionalKey(ProofFailure),
  mode: ProofMode,
  ms: Schema.Int,
  steps: Schema.Array(StepRecord),
  verdict: Schema.Literals(["ok", "fail"]),
});

export type ProofVerdictValue = typeof ProofVerdict.Type;

export interface ProofTrace {
  cleanup?: NonNullable<ProofVerdictValue["cleanup"]>;
  step?: ProofStepValue;
}

export const proofMachine = createMachine({
  id: "client-proof",
  initial: "import",
  states: {
    cleanup: {
      on: { FAIL: { target: "failed" }, OK: { target: "failed" } },
    },
    exchange: {
      on: { FAIL: { target: "cleanup" }, OK: { target: "outage" } },
    },
    failed: { type: "final" },
    health: { on: { FAIL: { target: "failed" }, OK: { target: "mint" } } },
    import: {
      on: {
        FAIL: { target: "failed" },
        OK: { target: "health" },
        SMOKED: { target: "passed" },
      },
    },
    lease: {
      on: { FAIL: { target: "cleanup" }, OK: { target: "exchange" } },
    },
    mint: { on: { FAIL: { target: "cleanup" }, OK: { target: "lease" } } },
    outage: {
      on: { FAIL: { target: "cleanup" }, OK: { target: "release" } },
    },
    passed: { type: "final" },
    release: {
      on: { FAIL: { target: "cleanup" }, OK: { target: "retire" } },
    },
    retire: { on: { FAIL: { target: "failed" }, OK: { target: "passed" } } },
  },
});

const isStep = Schema.is(ProofStep);

const recheckable: ReadonlySet<ProofStepValue> = new Set([
  "mint",
  "lease",
  "exchange",
  "outage",
  "release",
  "retire",
]);

export const budgetFor = (mode: ProofModeValue) =>
  mode === "full"
    ? PROOF_BUDGET_MS + OUTAGE_MS + RECONNECT_MS
    : PROOF_BUDGET_MS;

export interface HeapSamples {
  readonly after: number;
  readonly mid: number;
  readonly start: number;
}

const mebibytes = (bytes: number) => Math.round(bytes / 1_048_576);

export const outageFailure = (
  samples: HeapSamples,
  limit: number = HEAP_GROWTH_LIMIT_BYTES
): string | undefined => {
  const growth = samples.after - samples.start;

  return growth > limit
    ? `retained heap grew ${mebibytes(growth)} MiB across a ${OUTAGE_MS / 1000} s mailbox outage (start ${mebibytes(samples.start)}, mid ${mebibytes(samples.mid)}, after ${mebibytes(samples.after)} MiB; limit ${mebibytes(limit)})`
    : undefined;
};

const guarded = (effect: Effect.Effect<void, StepFailed>) =>
  effect.pipe(
    Effect.catchDefect((defect) =>
      Effect.fail(
        new StepFailed({
          class: "proof",
          detail: Predicate.isError(defect)
            ? `defect: ${defect.name}: ${defect.message}`
            : "defect: step crashed without an error",
        })
      )
    )
  );

const timedOut = (step: ProofStepValue, allowed: number, budget: number) =>
  step === "cleanup" && allowed === CLEANUP_GRACE_MS
    ? `${CLEANUP_GRACE_MS / 1000} s cleanup grace exceeded`
    : `${Math.round(budget / 1000)} s proof budget exceeded`;

const settled = (
  outcome: Result.Result<void, StepFailed>
): NonNullable<ProofVerdictValue["cleanup"]> =>
  Result.isSuccess(outcome)
    ? { ok: true }
    : { detail: clipDetail(outcome.failure.detail), ok: false };

const owing: ReadonlySet<ProofStepValue> = new Set([
  "mint",
  "lease",
  "exchange",
  "outage",
  "release",
  "retire",
]);

const actionsOf = (
  steps: typeof ProofSteps.Service
): Readonly<Record<ProofStepValue, Effect.Effect<void, StepFailed>>> => ({
  cleanup: steps.retire,
  exchange: steps.exchange,
  health: steps.health,
  import: steps.importGraphs,
  lease: steps.lease,
  mint: steps.mint,
  outage: steps.outage,
  release: steps.release,
  retire: steps.retire,
});

export const runProof = Effect.fn("ClientProof.run")(function* runProof(
  mode: ProofModeValue,
  budget: number = budgetFor(mode),
  trace: ProofTrace = {}
) {
  const steps = yield* ProofSteps;
  const actions = actionsOf(steps);
  const started = yield* Clock.currentTimeMillis;
  const deadline = started + budget;
  let owed = false;

  const settleOwed = Effect.suspend(() =>
    owed
      ? guarded(steps.retire).pipe(
          Effect.timeoutOrElse({
            duration: CLEANUP_GRACE_MS,
            orElse: () =>
              Effect.fail(
                new StepFailed({
                  class: "proof",
                  detail: `${CLEANUP_GRACE_MS / 1000} s cleanup grace exceeded after an interrupt`,
                })
              ),
          }),
          Effect.result,
          Effect.flatMap((outcome) =>
            Effect.sync(() => {
              trace.cleanup = settled(outcome);
            })
          )
        )
      : Effect.void
  );

  const reclassify = (failed: StepFailed, after: number) =>
    Effect.gen(function* reclassifyProofFailure() {
      if (failed.unreachable === true || unreachableDetail(failed.detail)) {
        return new StepFailed({
          class: "mailbox-unavailable",
          detail: `issuer or mailbox unreachable mid-proof: ${failed.detail}`,
        });
      }

      if (deadline - after < RECHECK_MS) {
        return failed;
      }

      const mailbox = yield* guarded(steps.recheck).pipe(
        Effect.timeout(RECHECK_MS),
        Effect.result
      );

      return Result.isFailure(mailbox)
        ? new StepFailed({
            class: "mailbox-unavailable",
            detail: `mailbox went away mid-proof: ${failed.detail}`,
          })
        : failed;
    });

  return yield* Effect.gen(function* proofLoop() {
    const records: (typeof StepRecord.Type)[] = [];
    let failure: typeof ProofFailure.Type | undefined;
    let cleanup: ProofVerdictValue["cleanup"];
    let [state] = initialTransition(proofMachine);

    while (state.status !== "done") {
      const step = state.value;

      if (!isStep(step)) {
        break;
      }

      trace.step = step;
      owed ||= owing.has(step);

      const before = yield* Clock.currentTimeMillis;

      const allowed =
        step === "cleanup"
          ? Math.max(deadline - before, CLEANUP_GRACE_MS)
          : Math.max(deadline - before, 0);

      const outcome = yield* guarded(actions[step]).pipe(
        Effect.timeoutOrElse({
          duration: allowed,
          orElse: () =>
            Effect.fail(
              new StepFailed({
                class: "proof",
                detail: timedOut(step, allowed, budget),
              })
            ),
        }),
        Effect.result
      );

      const after = yield* Clock.currentTimeMillis;

      records.push({ ms: after - before, ok: Result.isSuccess(outcome), step });

      if (step === "cleanup" || step === "retire") {
        owed = false;
      }

      if (step === "cleanup") {
        cleanup = settled(outcome);
        trace.cleanup = cleanup;
      } else if (Result.isFailure(outcome)) {
        const failed =
          outcome.failure.class === "proof" && recheckable.has(step)
            ? yield* reclassify(outcome.failure, after)
            : outcome.failure;

        failure = {
          class: failed.class,
          detail: clipDetail(failed.detail),
          step,
        };
      }

      let event: "OK" | "SMOKED" | "FAIL" = "FAIL";

      if (Result.isSuccess(outcome)) {
        event = step === "import" && mode === "smoke" ? "SMOKED" : "OK";
      }

      [state] = transition(proofMachine, state, { type: event });
    }

    const finished = yield* Clock.currentTimeMillis;

    const verdict: ProofVerdictValue = {
      mode,
      ms: finished - started,
      steps: records,
      verdict: state.value === "passed" ? "ok" : "fail",
    };

    if (failure !== undefined) {
      Object.assign(verdict, { failure });
    }

    if (cleanup !== undefined) {
      Object.assign(verdict, { cleanup });
    }

    return verdict;
  }).pipe(Effect.onInterrupt(() => settleOwed));
});
