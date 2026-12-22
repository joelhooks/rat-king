/* oxlint-disable typescript/promise-function-async -- Promise thunks are the pi-durable adapter boundary. */
// @effect-diagnostics asyncFunction:off -- Upstream Harness methods return Promises.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  CompactionTask,
  GenerationTask,
  Harness,
  LiveDoc,
} from "@earendil-works/pi-durable";
import type {
  AgentChange,
  ConversationId,
  HarnessInspection,
  HarnessOptions,
  ModelRef,
  Storage,
  SubmissionId as PiSubmissionId,
} from "@earendil-works/pi-durable";
import { Effect, Layer, Schema } from "effect";

import {
  AgentHarness,
  HarnessFailure,
  Settlement,
  SubmissionId,
} from "./port.ts";

const UpstreamSubmissionId = Schema.declare<PiSubmissionId>(
  (value): value is PiSubmissionId => Schema.is(SubmissionId)(value)
);

const operation = <A>(name: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) =>
      new HarnessFailure({
        operation: name,
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
    try: run,
  });

const canRestart = (
  pending: HarnessInspection,
  conversation: ConversationId,
  requestId: string
) => {
  const inputs = pending.submissions.filter((item) => item.type === "input");

  const generations = pending.tasks.filter(
    ({ record }) => record.kind === GenerationTask.definition.name
  );

  const generation =
    generations.length === 1 &&
    inputs.length === 1 &&
    inputs[0]?.status === "placed"
      ? generations[0]?.record.id
      : undefined;

  if (
    pending.submissions.some(
      (item) =>
        item.conversationId !== conversation ||
        (item.type === "input"
          ? item.requestId !== requestId
          : !/^compaction:[1-9]\d*$/u.test(item.requestId ?? ""))
    )
  ) {
    return false;
  }

  return pending.tasks.every(({ record, state }) => {
    if (record.conversationId !== conversation || state.kind === "blocked") {
      return false;
    }

    if (
      record.kind === CompactionTask.definition.name &&
      record.version === CompactionTask.definition.version &&
      record.background &&
      record.owner === undefined
    ) {
      return true;
    }

    return (
      generation !== undefined &&
      (record.id === generation || record.owner === generation)
    );
  });
};

export const piDurableLayer = (
  storage: Storage,
  options: HarnessOptions,
  model: ModelRef,
  agent: Pick<AgentChange, "thinkingLevel"> = {},
  reconcileModel = false
) =>
  Layer.effect(
    AgentHarness,
    Effect.gen(function* open() {
      const harness = yield* Effect.acquireRelease(
        operation("open", () =>
          Harness.open(storage, options, BACKGROUND_CONTEXT)
        ),
        (owned) =>
          operation("close", () => owned.close(BACKGROUND_CONTEXT)).pipe(
            Effect.orDie
          )
      );

      const root = yield* operation("root", () =>
        harness.root(BACKGROUND_CONTEXT, {
          agent: { ...agent, model },
        })
      );

      if (reconcileModel) {
        const current = yield* operation("configured-model", () =>
          root.agent(BACKGROUND_CONTEXT)
        );

        if (
          current.model?.provider !== model.provider ||
          current.model?.modelId !== model.modelId
        ) {
          const pending = yield* operation("inspect-model-switch", () =>
            harness.inspect(BACKGROUND_CONTEXT)
          );

          if (pending.tasks.length > 0 || pending.submissions.length > 0) {
            return yield* new HarnessFailure({
              operation: "configure",
              reason: "Model switch requires an idle harness",
            });
          }

          yield* operation("reset-model-context", () =>
            root.reset(undefined, BACKGROUND_CONTEXT)
          );
          yield* operation("configure-model", () =>
            root.configure({ ...agent, model }, BACKGROUND_CONTEXT)
          );
        }
      }

      return AgentHarness.of({
        finishCompaction: Effect.fn("AgentHarness.finishCompaction")(
          function* finishCompaction() {
            const pending = yield* operation("inspect-compaction", () =>
              harness.inspect(BACKGROUND_CONTEXT)
            );

            if (
              pending.scheduling !== "running" ||
              pending.submissions.some((item) => item.type === "input")
            ) {
              return yield* Effect.void;
            }

            const running = pending.tasks.filter(
              ({ record }) =>
                record.kind === CompactionTask.definition.name &&
                record.background &&
                record.conversationId === root.id &&
                record.owner === undefined
            );

            const waits = running.map(({ record }) =>
              operation("finish-compaction", () =>
                harness.waitForTask(record.id, BACKGROUND_CONTEXT)
              )
            );

            yield* Effect.all(waits).pipe(Effect.timeoutOption("10 seconds"));

            return yield* Effect.void;
          }
        ),
        reconcile: Effect.fn("AgentHarness.reconcile")(
          function* reconcile(canAbandon) {
            const pending = yield* operation("inspect-recovery", () =>
              harness.inspect(BACKGROUND_CONTEXT)
            );

            const inputs = pending.submissions.filter(
              (item) => item.type === "input"
            );

            for (const input of inputs) {
              if (
                input.conversationId !== root.id ||
                input.requestId === undefined ||
                !(yield* canAbandon(input.requestId, input.id))
              ) {
                continue;
              }

              if (pending.scheduling !== "paused") {
                return yield* new HarnessFailure({
                  operation: "reconcile",
                  reason: "Cannot withdraw work while the scheduler is running",
                });
              }

              if (input.status === "queued") {
                yield* operation("withdraw-input", () =>
                  harness.abortSubmission(input.id, BACKGROUND_CONTEXT, root.id)
                );
                continue;
              }

              if (
                input.status !== "placed" ||
                inputs.length !== 1 ||
                !canRestart(pending, root.id, input.requestId)
              ) {
                return yield* new HarnessFailure({
                  operation: "reconcile",
                  reason: "Cannot isolate abandoned input",
                });
              }

              const live = yield* operation("inspect-run", () =>
                harness.snapshot(LiveDoc, root.id, BACKGROUND_CONTEXT)
              );

              const run = live?.run;

              if (
                !run ||
                run.inputs.length !== 1 ||
                run.inputs[0] !== input.id ||
                !pending.tasks.some(
                  ({ record }) =>
                    record.id === run.taskId &&
                    record.kind === GenerationTask.definition.name
                )
              ) {
                return yield* new HarnessFailure({
                  operation: "reconcile",
                  reason: "No exclusive run for abandoned input",
                });
              }

              yield* operation("abort-run", () =>
                harness.abortTask(run.taskId, BACKGROUND_CONTEXT)
              );
              yield* operation("omit-abandoned-input", () =>
                root.commit(
                  (tx) =>
                    tx.appendEntry(root.id, {
                      edits: [{ action: "omit", target: input.entry }],
                      kind: "agent.abandoned",
                    }),
                  BACKGROUND_CONTEXT
                )
              );
              yield* operation("settle-abort", () =>
                harness.waitForTask(run.taskId, BACKGROUND_CONTEXT)
              );
            }

            return yield* Effect.void;
          }
        ),
        resume: Effect.fn("AgentHarness.resume")(function* resume(requestId) {
          const pending = yield* operation("inspect-resume", () =>
            harness.inspect(BACKGROUND_CONTEXT)
          );

          if (!canRestart(pending, root.id, requestId)) {
            return yield* new HarnessFailure({
              operation: "resume",
              reason: "Unrelated work requires reconciliation before resume",
            });
          }

          return yield* Effect.try({
            catch: (cause) =>
              new HarnessFailure({
                operation: "resume",
                reason: String(cause),
              }),
            try: () => {
              harness.resume();
            },
          });
        }),
        submit: Effect.fn("AgentHarness.submit")(function* submit(input) {
          const submission = yield* operation("submit", () =>
            root.submit(
              {
                content: input.content,
                requestId: input.requestId,
                type: "input",
              },
              BACKGROUND_CONTEXT
            )
          );

          return yield* Schema.decodeUnknownEffect(SubmissionId)(
            submission.id
          ).pipe(
            Effect.mapError(
              () =>
                new HarnessFailure({
                  operation: "submit",
                  reason: "Invalid persisted submission ID",
                })
            )
          );
        }),
        wait: Effect.fn("AgentHarness.wait")(function* wait(id) {
          const result = yield* operation("wait", async () => {
            const submission = await harness.submission(
              Schema.decodeUnknownSync(UpstreamSubmissionId)(id),
              BACKGROUND_CONTEXT
            );

            if (!submission) {
              throw new Error("Submission not found");
            }

            const settled = await submission.wait(BACKGROUND_CONTEXT);

            if (settled.status !== "done" || settled.type !== "input") {
              return Settlement.cases.Unanswered.make({
                id,
                reason:
                  "reason" in settled
                    ? [
                        settled.reason,
                        "detail" in settled
                          ? JSON.stringify(settled.detail)
                          : undefined,
                      ]
                        .filter(Boolean)
                        .join(": ")
                    : settled.status,
              });
            }

            const entry = await root.commit(
              (tx) => tx.entry(AssistantEntry, settled.answer),
              BACKGROUND_CONTEXT
            );

            const message = entry?.model?.find(
              (item) => item.role === "assistant"
            );

            if (!message) {
              throw new Error(
                "Settled answer entry is missing its assistant message"
              );
            }

            const answer = message.content
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .join("");

            return Settlement.cases.Done.make({ answer, id });
          });

          return result;
        }),
      });
    })
  );
