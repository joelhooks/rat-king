/* oxlint-disable typescript/promise-function-async -- Direct SDK Promise thunks and scripted faux responses. */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import {
  CompactionTask,
  createRegistry,
  Harness,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { it } from "@effect/vitest";
import { Deferred, Effect, Layer } from "effect";
import { expect } from "vitest";

import { seal } from "../../envelope/src/envelope.ts";
import {
  payload,
  sealed,
  recipientDid,
  senderDid,
} from "../../envelope/test/helpers.ts";
import { hostedLimits } from "../src/hosted-limits.ts";
import {
  AgentJournal,
  AgentKeys,
  AgentMailbox,
  drainMailbox,
  Journal,
} from "../src/mailbox-loop.ts";
import { piDurableLayer } from "../src/pi-durable.ts";
import {
  AgentHarness,
  HarnessFailure,
  RequestId,
  SubmissionId,
} from "../src/port.ts";
import { restartStorage, sqliteFixture } from "./restart-storage.ts";

const model = { modelId: "faux-1", provider: "faux" };

const agent = { thinkingLevel: "off" } as const;

const answer = fauxAssistantMessage("Faux agent answer.");

const next = RequestId.make("sender/next");

const runtime = (respond: FauxResponseFactory) => {
  const models = createModels();
  const faux = fauxProvider({ api: "faux" });
  faux.setResponses(Array.from({ length: 10 }, () => respond));
  models.setProvider(faux.provider);

  return {
    models,
    registry: createRegistry(),
    settings: {
      retry: { baseDelayMs: 0, enabled: false, maxRetries: 0 },
      stream: { maxRetries: 0, timeoutMs: 45_000 },
    },
  };
};

const hold = (
  started: Deferred.Deferred<boolean>,
  signal: AbortSignal | undefined
) =>
  // @effect-diagnostics newPromise:off -- The faux provider awaits its abort signal outside Effect.
  // oxlint-disable-next-line promise/avoid-new -- Hold the provider until Harness.close signals the running invocation.
  new Promise<typeof answer>((resolve) => {
    signal?.addEventListener(
      "abort",
      () => {
        resolve(answer);
      },
      { once: true }
    );
    Deferred.doneUnsafe(started, Effect.succeed(true));
  });

const interrupt = (storage: SqliteStorage, respond: FauxResponseFactory) =>
  Effect.gen(function* start() {
    const harness = yield* Effect.acquireRelease(
      Effect.promise(() =>
        Harness.open(storage, runtime(respond), BACKGROUND_CONTEXT)
      ),
      (owned) => Effect.promise(() => owned.close(BACKGROUND_CONTEXT))
    );

    const root = yield* Effect.promise(() =>
      harness.root(BACKGROUND_CONTEXT, { agent: { ...agent, model } })
    );

    return { harness, root };
  });

const budgetFixture = Effect.gen(function* budgetFixture() {
  const db = yield* sqliteFixture;
  let now = 1000;

  const meter = (requestCap: number) =>
    hostedLimits(
      { exec: (query, ...values) => db.prepare(query).all(...values) },
      { answers: 3, desk: "desk", requestCap, windowMs: 600_000 },
      () => now
    );

  const usage = () =>
    db
      .prepare("SELECT requests FROM agent_usage ORDER BY day")
      .all()
      .map((row) => row.requests);

  return {
    advance: () => {
      now += 86_400_000;
    },
    meter,
    usage,
  };
});

it.live(
  "a refused Pi retry pauses rather than failing the input and the next day resumes the same submission",
  () =>
    Effect.gen(function* retry() {
      const { meter, usage, advance } = yield* budgetFixture;
      const executor = yield* restartStorage;

      const storage = yield* Effect.promise(() =>
        SqliteStorage.open(executor())
      );

      const limits = meter(1);

      const options = runtime(
        (_ctx, stream) =>
          limits.charge(stream?.signal) ??
          fauxAssistantMessage("", {
            errorMessage: "429 overloaded",
            stopReason: "error",
          })
      );

      options.settings.retry.enabled = true;
      options.settings.retry.maxRetries = 1;

      const id = yield* Effect.gen(function* trigger() {
        const harness = yield* AgentHarness;
        yield* harness.resume(next);

        const submission = yield* harness.submit({
          content: "one question",
          requestId: next,
        });

        const outcome = yield* harness
          .wait(submission)
          .pipe(Effect.raceFirst(limits.exhausted));

        expect(outcome).toBe(true);

        return submission;
      }).pipe(
        Effect.provide(piDurableLayer(storage, options, model, agent, true))
      );

      expect(usage()).toEqual([1]);
      expect(meter(1).available()).toBe(false);
      advance();
      const fresh = meter(1);

      const reopened = yield* Effect.promise(() =>
        SqliteStorage.open(executor())
      );

      const resumed = runtime(
        (_ctx, stream) => fresh.charge(stream?.signal) ?? answer
      );

      yield* Effect.gen(function* settle() {
        const harness = yield* AgentHarness;
        yield* harness.resume(next);
        expect(yield* harness.wait(id)).toMatchObject({
          answer: "Faux agent answer.",
        });
      }).pipe(
        Effect.provide(piDurableLayer(reopened, resumed, model, agent, true))
      );
      expect(usage()).toEqual([1, 1]);
    }),
  10_000
);

const sendNext = Effect.gen(function* sendNext() {
  const harness = yield* AgentHarness;
  yield* harness.resume(next);

  const id = yield* harness.submit({
    content: "next question",
    requestId: next,
  });

  expect(yield* harness.wait(id)).toMatchObject({
    answer: "Faux agent answer.",
  });
});

it.live(
  "an interrupted automatic compaction resumes after restart without blocking the next input",
  () =>
    Effect.gen(function* restart() {
      const { meter, usage } = yield* budgetFixture;
      const limits = meter(20);
      const executor = yield* restartStorage;
      const started = yield* Deferred.make<boolean>();

      const storage = yield* Effect.promise(() =>
        SqliteStorage.open(executor())
      );

      yield* Effect.scoped(
        Effect.gen(function* compact() {
          const { harness, root } = yield* interrupt(
            storage,
            (_context, options) =>
              limits.charge(options?.signal) ??
              (options?.cacheRetention === "none"
                ? hold(started, options.signal)
                : answer)
          );

          for (let i = 0; i < 3; i += 1) {
            const submission = yield* Effect.promise(() =>
              root.submit(
                {
                  content: "word ".repeat(20_000),
                  requestId: `sender/${i}`,
                  type: "input",
                },
                BACKGROUND_CONTEXT
              )
            );

            expect(
              (yield* Effect.promise(() => submission.wait(BACKGROUND_CONTEXT)))
                .status
            ).toBe("done");
          }

          yield* Deferred.await(started);

          const pending = yield* Effect.promise(() =>
            harness.inspect(BACKGROUND_CONTEXT)
          );

          expect(pending.submissions).toHaveLength(0);
          expect(pending.tasks).toMatchObject([
            {
              record: {
                background: true,
                kind: CompactionTask.definition.name,
              },
            },
          ]);
        })
      );

      const reopened = yield* Effect.promise(() =>
        SqliteStorage.open(executor())
      );

      expect(usage()).toEqual([4]);
      const resumed = yield* Deferred.make<boolean>();

      const options = runtime((_context, stream) => {
        const holdRequest = limits.charge(stream?.signal);

        if (holdRequest) {
          return holdRequest;
        }

        if (stream?.cacheRetention === "none") {
          Deferred.doneUnsafe(resumed, Effect.succeed(true));

          return fauxAssistantMessage("summary");
        }

        return answer;
      });

      yield* Effect.scoped(
        Effect.gen(function* afterRestart() {
          yield* sendNext;
          yield* Deferred.await(resumed);
        }).pipe(
          Effect.provide(piDurableLayer(reopened, options, model, agent, true))
        )
      );
      expect(usage()).toEqual([6]);
    }),
  15_000
);

it.live(
  "scoped drains let summaries finish without spending repeated requests",
  () =>
    Effect.gen(function* compaction() {
      const executor = yield* restartStorage;
      let summaries = 0;
      let completed = 0;

      const options = runtime((_context, stream) => {
        if (stream?.cacheRetention !== "none") {
          return answer;
        }

        summaries += 1;

        const timer = AbortSignal.timeout(75);

        const done = stream.signal
          ? AbortSignal.any([stream.signal, timer])
          : timer;

        // @effect-diagnostics newPromise:off -- Pi's faux provider awaits a cancellable response outside Effect.
        // oxlint-disable-next-line promise/avoid-new -- Distinguish summary completion from cancellation at harness close.
        return new Promise<typeof answer>((resolve) => {
          done.addEventListener(
            "abort",
            () => {
              if (timer.aborted) {
                completed += 1;
              }

              resolve(fauxAssistantMessage("summary"));
            },
            { once: true }
          );
        });
      });

      for (let i = 0; i < 6; i += 1) {
        const storage = yield* Effect.promise(() =>
          SqliteStorage.open(executor())
        );

        const requestId = RequestId.make(`sender/${i}`);
        yield* Effect.scoped(
          Effect.gen(function* drain() {
            const harness = yield* AgentHarness;
            yield* harness.resume(requestId);

            const id = yield* harness.submit({
              content: "word ".repeat(20_000),
              requestId,
            });

            yield* harness.wait(id);
            yield* harness.finishCompaction();
          }).pipe(
            Effect.provide(piDurableLayer(storage, options, model, agent, true))
          )
        );
      }

      expect(completed).toBeGreaterThan(0);
      expect(summaries).toBe(completed);
    }),
  15_000
);

const abandoned = RequestId.make(`${senderDid}/${payload().aad.messageId}`);

const interruptedInput = Effect.gen(function* interruptedInput() {
  const executor = yield* restartStorage;
  const started = yield* Deferred.make<boolean>();
  const storage = yield* Effect.promise(() => SqliteStorage.open(executor()));

  const id = yield* Effect.scoped(
    Effect.gen(function* active() {
      const { root } = yield* interrupt(storage, (_context, options) =>
        hold(started, options?.signal)
      );

      const submission = yield* Effect.promise(() =>
        root.submit(
          { content: "abandoned input", requestId: abandoned, type: "input" },
          BACKGROUND_CONTEXT
        )
      );

      yield* Deferred.await(started);

      return SubmissionId.make(submission.id);
    })
  );

  const { keys, envelope } = yield* sealed();

  const parent = {
    messageId: payload("3m7x2ka4xv22f").aad.messageId,
    senderDid: envelope.aad.recipientDid,
  };

  const fresh = yield* seal({
    payload: { ...payload("3m7x2ka4xv22b"), replyTo: parent },
    recipientKey: keys.recipient.publicKey,
    recipientKeyId: `${recipientDid}#encryption`,
    signingKey: keys.sender.privateKey,
    signingKeyId: `${senderDid}#atproto`,
  });

  const calls: string[] = [];
  const reopened = yield* Effect.promise(() => SqliteStorage.open(executor()));

  const options = runtime((context) => {
    calls.push(JSON.stringify(context.messages));

    return answer;
  });

  const replies: string[] = [];

  const services = (
    snapshot:
      | "failed"
      | "eligible"
      | "settled"
      | "unowned"
      | "mismatch"
      | "held"
  ) =>
    Layer.mergeAll(
      Layer.succeed(AgentKeys, {
        agreement: keys.recipient.privateKey,
        did: recipientDid,
        resolve: (_did, _keyId, purpose) =>
          Effect.succeed(
            purpose === "authentication"
              ? keys.sender.publicKey
              : keys.recipient.publicKey
          ),
        signing: keys.sender.privateKey,
      }),
      Layer.succeed(AgentJournal, {
        read: (requestId) => {
          if (snapshot === "held" && requestId !== abandoned) {
            return Effect.succeed(
              Journal.cases.pending.make({ replyId: "3m7x2ka4xv22d" })
            );
          }

          return Effect.succeed(
            requestId === abandoned && snapshot !== "unowned"
              ? Journal.cases.submitted.make({
                  id: snapshot === "mismatch" ? SubmissionId.make(id + 1) : id,
                  replyId: "3m7x2ka4xv22c",
                })
              : undefined
          );
        },
        replyId: () => Effect.succeed("3m7x2ka4xv22d"),
        write: () => Effect.void,
      }),
      Layer.succeed(AgentMailbox, {
        ack: () => Effect.void,
        fail: () => Effect.die("unexpected mailbox failure"),
        inject: () => Effect.void,
        pending: () =>
          snapshot === "failed"
            ? Effect.fail(
                new HarnessFailure({
                  operation: "list",
                  reason: "partial snapshot",
                })
              )
            : Effect.succeed([
                {
                  admittedAt: "2026-01-01T00:00:00Z",
                  envelope: snapshot === "eligible" ? envelope : fresh,
                },
                ...(snapshot === "held"
                  ? [{ admittedAt: "2026-01-01T00:00:01Z", envelope }]
                  : []),
              ]),
        send: (reply) =>
          Effect.sync(() => {
            replies.push(reply.aad.messageId);
          }),
      })
    );

  return {
    calls,
    held: services("held"),
    id,
    layer: piDurableLayer(reopened, options, model, agent, true),
    parent,
    replies,
    run: (snapshot: Parameters<typeof services>[0], wakeSince = 0) =>
      drainMailbox({ wakeSince }).pipe(Effect.provide(services(snapshot))),
    switching: piDurableLayer(
      reopened,
      options,
      { ...model, provider: "other" },
      agent,
      true
    ),
  };
});

it.live("a model switch cannot replace an interrupted submission", () =>
  Effect.gen(function* switching() {
    const fixture = yield* interruptedInput;

    const failure = yield* AgentHarness.pipe(
      Effect.provide(fixture.switching),
      Effect.flip
    );

    expect(failure).toMatchObject({
      reason: "Model switch requires an idle harness",
    });
    expect(fixture.calls).toEqual([]);
  })
);

it.live(
  "a held follow-up schedules its own retry after the interrupted question settles",
  () =>
    Effect.gen(function* held() {
      const { meter } = yield* budgetFixture;
      const fixture = yield* interruptedInput;
      const limits = meter(25);

      for (let i = 0; i < 3; i += 1) {
        limits.reserve(`prior-${i}`, `reply-${i}`, fixture.parent);
      }

      const result = yield* drainMailbox({ limits, wakeSince: 0 }).pipe(
        Effect.provide([fixture.held, fixture.layer])
      );

      expect(result).toEqual({ more: false, retryAt: 601_000 });
      expect(fixture.replies).toEqual(["3m7x2ka4xv22c"]);
    })
);

it.live(
  "an older held thread cannot displace an interrupted submission after its window opens",
  () =>
    Effect.gen(function* older() {
      const { meter, advance } = yield* budgetFixture;
      const limits = meter(25);
      const fixture = yield* interruptedInput;

      for (let i = 0; i < 3; i += 1) {
        limits.reserve(`prior-${i}`, `reply-${i}`, fixture.parent);
      }

      expect(
        limits.reserve(
          `${senderDid}/3m7x2ka4xv22b`,
          "3m7x2ka4xv22d",
          fixture.parent
        )
      ).toBeDefined();
      advance();
      const refreshed: string[] = [];
      const reopened = meter(25);
      yield* drainMailbox({
        limits: {
          ...reopened,
          answered: (id) => {
            refreshed.push(id);
            reopened.answered(id);
          },
        },
        wakeSince: 0,
      }).pipe(Effect.provide([fixture.held, fixture.layer]));
      expect(refreshed).toEqual([abandoned, `${senderDid}/3m7x2ka4xv22b`]);
      expect(fixture.replies).toEqual(["3m7x2ka4xv22c", "3m7x2ka4xv22d"]);
      expect(fixture.calls).toHaveLength(2);
    })
);

it.live(
  "a settled mailbox input is aborted before scheduler restart and the next question is answered",
  () =>
    Effect.gen(function* recover() {
      const fixture = yield* interruptedInput;
      yield* Effect.gen(function* reconcile() {
        const harness = yield* AgentHarness;
        yield* fixture.run("settled");
        expect(yield* harness.wait(fixture.id)).toMatchObject({
          reason: "aborted",
        });
      }).pipe(Effect.provide(fixture.layer));
      expect(fixture.replies).toHaveLength(1);
      expect(fixture.calls).toHaveLength(1);
      expect(fixture.calls[0]).not.toContain("abandoned input");
    })
);

it.live(
  "moving the cutoff past a submitted question still completes its reply and unblocks the next question",
  () =>
    Effect.gen(function* movedCutoff() {
      const fixture = yield* interruptedInput;
      yield* Effect.gen(function* restart() {
        yield* fixture.run("eligible", Date.parse("2026-02-01T00:00:00Z"));
        expect(fixture.replies).toEqual(["3m7x2ka4xv22c"]);
        yield* fixture.run("settled");
        expect(fixture.replies).toEqual(["3m7x2ka4xv22c", "3m7x2ka4xv22d"]);
      }).pipe(Effect.provide(fixture.layer));
      expect(fixture.calls).toHaveLength(2);
    })
);

it.live(
  "reconciliation refuses to withdraw an input from a running scheduler",
  () =>
    Effect.gen(function* running() {
      const executor = yield* restartStorage;

      const storage = yield* Effect.promise(() =>
        SqliteStorage.open(executor())
      );

      const started = yield* Deferred.make<boolean>();

      const options = runtime((_context, stream) =>
        hold(started, stream?.signal)
      );

      yield* Effect.gen(function* attempt() {
        const harness = yield* AgentHarness;
        yield* harness.submit({ content: "running", requestId: next });
        yield* Deferred.await(started);
        expect(
          yield* harness.reconcile(() => Effect.succeed(true)).pipe(Effect.flip)
        ).toMatchObject({
          operation: "reconcile",
          reason: "Cannot withdraw work while the scheduler is running",
        });
      }).pipe(
        Effect.provide(piDurableLayer(storage, options, model, agent, true))
      );
    })
);

it.live("a failed snapshot cannot abort or resume a still-eligible input", () =>
  Effect.gen(function* incomplete() {
    const fixture = yield* interruptedInput;
    yield* Effect.gen(function* retry() {
      const harness = yield* AgentHarness;
      expect(yield* fixture.run("failed").pipe(Effect.flip)).toMatchObject({
        operation: "list",
      });
      expect(fixture.calls).toHaveLength(0);

      for (const snapshot of ["unowned", "mismatch"] as const) {
        expect(yield* fixture.run(snapshot).pipe(Effect.flip)).toMatchObject({
          operation: "resume",
        });
      }

      yield* fixture.run("eligible");
      expect(yield* harness.wait(fixture.id)).toMatchObject({
        answer: "Faux agent answer.",
      });
    }).pipe(Effect.provide(fixture.layer));
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.calls[0]).toContain("abandoned input");
    expect(fixture.replies).toHaveLength(1);
  })
);
