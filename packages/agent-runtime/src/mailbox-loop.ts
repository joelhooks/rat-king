import { EnvelopeFailure, open, seal, suite } from "@rat-king/envelope";
import * as Defs from "@rat-king/lexicon/defs";
import { Clock, Context, Effect, Match, Result, Schema } from "effect";
import type { Scope } from "effect";
import { createMachine, transition } from "xstate";

import { AgentJournal, Journal } from "./agent-journal.ts";
import type { JournalValue } from "./agent-journal.ts";
import { AgentKeys } from "./agent-keys.ts";
import { AgentHarness, HarnessFailure, RequestId, Settlement } from "./port.ts";

export { AgentJournal, Journal } from "./agent-journal.ts";

export type { JournalValue } from "./agent-journal.ts";

export { AgentKeys } from "./agent-keys.ts";

export type { LoopKeys } from "./agent-keys.ts";

export const loopLifecycle = createMachine({
  context: {},
  id: "mailbox-loop",
  initial: "pending",
  states: {
    acked: { type: "final" },
    answered: { on: { sealed: { target: "sealed" } } },
    failed: { type: "final" },
    pending: {
      on: {
        skipped: { target: "skipped" },
        submitted: { target: "submitted" },
        unanswered: { target: "unanswered" },
      },
    },
    replied: { on: { acked: { target: "acked" } } },
    sealed: { on: { replied: { target: "replied" } } },
    skipped: { type: "final" },
    submitted: {
      on: {
        answered: { target: "answered" },
        drop: { target: "failed" },
        unanswered: { target: "unanswered" },
      },
    },
    unanswered: { on: { failed: { target: "failed" } } },
  },
});

export const dropReason = "Operator dropped a stuck question";

export const dropQuestion = Effect.fn("Agent.dropQuestion")(
  function* dropQuestion(
    acquire: Effect.Effect<LoopMailbox, HarnessFailure, Scope.Scope>,
    journal: AgentJournal["Service"],
    message: Defs.MessageRefValue
  ) {
    const requestId = `${message.senderDid}/${message.messageId}`;
    const row = yield* journal.read(requestId);

    if (!row || !Journal.guards.submitted(row)) {
      return false;
    }

    const mailbox = yield* acquire;
    const pending = yield* mailbox.pending();

    if (
      !pending.some(
        ({ envelope: { aad } }) =>
          aad.senderDid === message.senderDid &&
          aad.messageId === message.messageId
      )
    ) {
      return false;
    }

    yield* mailbox.fail(message, dropReason);
    yield* journal.write(
      requestId,
      Journal.cases.failed.make({ droppedId: row.id, reason: dropReason })
    );

    return true;
  }
);

export const drainLimit = 10;

export const lookupRetryMillis = 60_000;

export interface PendingMail {
  readonly envelope: Defs.EncryptedEnvelopeValue;
  readonly admittedAt: string | undefined;
}

export interface LoopMailbox {
  readonly skipped?: (message: Defs.MessageRefValue) => void;
  readonly keepAlive?: Effect.Effect<never, HarnessFailure>;
  readonly ack: (
    message: Defs.MessageRefValue
  ) => Effect.Effect<void, HarnessFailure>;
  readonly fail: (
    message: Defs.MessageRefValue,
    reason: string
  ) => Effect.Effect<void, HarnessFailure>;
  readonly inject: (
    message: Defs.MessageRefValue
  ) => Effect.Effect<void, HarnessFailure>;
  readonly pending: () => Effect.Effect<readonly PendingMail[], HarnessFailure>;
  readonly send: (
    envelope: Defs.EncryptedEnvelopeValue
  ) => Effect.Effect<void, HarnessFailure>;
}

export class AgentMailbox extends Context.Service<AgentMailbox, LoopMailbox>()(
  "@rat-king/AgentMailbox"
) {}

const noteSkip = (
  mailbox: LoopMailbox,
  message: Defs.MessageRefValue,
  stored: JournalValue
) => {
  if (Journal.guards.skipped(stored)) {
    mailbox.skipped?.(message);
  }
};

const terminal = (stored: JournalValue) =>
  Journal.guards.skipped(stored) ||
  Journal.guards.acked(stored) ||
  Journal.guards.failed(stored);

const priority = (
  unfinished: ReadonlySet<string>,
  id: string,
  row: JournalValue | undefined
) => {
  if (unfinished.has(id)) {
    return 0;
  }

  return row && Journal.guards.submitted(row) ? 1 : 2;
};

export interface DrainLimits {
  readonly drained: () => void;
  readonly answered: (requestId: string) => void;
  readonly available: () => boolean;
  readonly reserve: (
    requestId: string,
    replyId: string,
    parent: Defs.MessageRefValue | undefined
  ) => number | undefined;
}

export const drainMailbox = Effect.fn("Agent.drainMailbox")(
  function* drainMailbox(policy: {
    readonly wakeSince: number;
    readonly limits?: DrainLimits;
  }) {
    const mailbox = yield* AgentMailbox;
    const journal = yield* AgentJournal;
    const keys = yield* AgentKeys;
    const harness = yield* AgentHarness;

    const pending = yield* mailbox
      .pending()
      .pipe(
        Effect.tapCause(() =>
          Effect.logError(
            "Hosted mailbox snapshot unavailable; no inputs reconciled"
          )
        )
      );

    const active = new Set(
      pending.map(
        ({ envelope: { aad } }) => `${aad.senderDid}/${aad.messageId}`
      )
    );

    const unfinished = new Set<string>();
    yield* harness.reconcile(
      Effect.fnUntraced(function* canAbandon(requestId, id) {
        if (active.has(requestId)) {
          unfinished.add(requestId);

          return false;
        }

        const row = yield* journal.read(requestId);

        return (
          row !== undefined &&
          (Journal.guards.pending(row) ||
            (Journal.guards.submitted(row) && row.id === id) ||
            (Journal.guards.failed(row) && row.droppedId === id))
        );
      })
    );

    let processed = 0;
    let retryAt: number | undefined;

    const rows = yield* Effect.forEach(
      Effect.fnUntraced(function* load({ envelope, admittedAt }: PendingMail) {
        const message = yield* Schema.decodeUnknownEffect(Defs.MessageRef)({
          messageId: envelope.aad.messageId,
          senderDid: envelope.aad.senderDid,
        });

        const requestId = yield* Schema.decodeEffect(RequestId)(
          `${message.senderDid}/${message.messageId}`
        );

        const stored = yield* journal.read(requestId);

        return {
          admittedAt,
          envelope,
          message,
          priority: priority(unfinished, requestId, stored),
          requestId,
          stored,
        };
      })
    )(pending);

    for (const {
      envelope,
      admittedAt,
      message,
      requestId,
      stored,
    } of rows.toSorted((a, b) => a.priority - b.priority)) {
      if (stored && terminal(stored)) {
        noteSkip(mailbox, message, stored);

        continue;
      }

      if (
        stored === undefined &&
        (admittedAt === undefined ||
          !(Date.parse(admittedAt) >= policy.wakeSince))
      ) {
        yield* journal.write(
          requestId,
          Journal.cases.skipped.make({ reason: "before-activation" })
        );
        mailbox.skipped?.(message);

        continue;
      }

      if (processed === drainLimit) {
        return { more: true, retryAt };
      }

      if (policy.limits && !policy.limits.available()) {
        return { more: true, retryAt };
      }

      let held: number | undefined;
      let unanswered = false;

      let current: JournalValue =
        stored ??
        Journal.cases.pending.make({ replyId: yield* journal.replyId() });

      if (stored === undefined) {
        yield* journal.write(requestId, current);
      }

      const save = Effect.fn("Agent.checkpoint")(function* save(
        next: JournalValue
      ) {
        const [snapshot] = transition(
          loopLifecycle,
          loopLifecycle.resolveState({ context: {}, value: current._tag }),
          { type: next._tag }
        );

        if (snapshot.value !== next._tag) {
          return yield* new HarnessFailure({
            operation: "checkpoint",
            reason: "Invalid loop transition",
          });
        }

        yield* journal.write(requestId, next);
        current = next;

        return yield* Effect.void;
      });

      const step = (checkpoint: JournalValue) =>
        Match.value(checkpoint).pipe(
          Match.tagsExhaustive({
            acked: () => Effect.void,
            answered: (state) =>
              Effect.gen(function* sealReply() {
                const payload = yield* Schema.decodeUnknownEffect(
                  Schema.toType(Defs.SigningPayload)
                )({
                  aad: {
                    messageId: state.replyId,
                    recipientDid: message.senderDid,
                    recipientKeyId: `${message.senderDid}#encryption`,
                    senderDid: keys.did,
                  },
                  autoReply: true,
                  body: new TextEncoder().encode(state.answer),
                  replyTo: message,
                  suite,
                  version: 1,
                });

                const reply = yield* seal({
                  payload,
                  recipientKey: yield* keys.resolve(
                    message.senderDid,
                    payload.aad.recipientKeyId,
                    "keyAgreement"
                  ),
                  recipientKeyId: payload.aad.recipientKeyId,
                  signingKey: keys.signing,
                  signingKeyId: `${keys.did}#atproto`,
                });

                yield* save(Journal.cases.sealed.make({ envelope: reply }));
              }),
            failed: () => Effect.void,
            pending: (state) =>
              Effect.gen(function* submitMessage() {
                const opened = yield* open({
                  envelope,
                  recipientDid: keys.did,
                  recipientKey: keys.agreement,
                  recipientKeyId: `${keys.did}#encryption`,
                  resolveSigningKey: (did, keyId) =>
                    keys.resolve(did, keyId, "authentication").pipe(
                      Effect.catchTag("HarnessFailure", ({ reason }) => {
                        unanswered = true;

                        return Effect.fail(new EnvelopeFailure({ reason }));
                      })
                    ),
                }).pipe(Effect.result);

                if (unanswered) {
                  held = (yield* Clock.currentTimeMillis) + lookupRetryMillis;

                  return yield* Effect.void;
                }

                if (Result.isFailure(opened)) {
                  return yield* save(
                    Journal.cases.unanswered.make({
                      reason: "Invalid incoming envelope",
                    })
                  );
                }

                const payload = opened.success;

                if (payload.autoReply === true) {
                  yield* save(
                    Journal.cases.skipped.make({ reason: "auto-reply" })
                  );
                  mailbox.skipped?.(message);

                  return yield* Effect.void;
                }

                const content = yield* Effect.try({
                  catch: () => "Invalid UTF-8",
                  try: () =>
                    new TextDecoder("utf-8", {
                      fatal: true,
                      ignoreBOM: false,
                    }).decode(payload.body),
                }).pipe(Effect.result);

                if (Result.isFailure(content)) {
                  return yield* save(
                    Journal.cases.unanswered.make({
                      reason: "Invalid incoming envelope",
                    })
                  );
                }

                held = policy.limits?.reserve(
                  requestId,
                  `${keys.did}/${state.replyId}`,
                  payload.replyTo
                );

                if (held !== undefined) {
                  return yield* Effect.void;
                }

                yield* mailbox.inject(message);
                yield* harness.resume(requestId);

                const id = yield* harness.submit({
                  content: content.success,
                  requestId,
                });

                yield* save(
                  Journal.cases.submitted.make({ id, replyId: state.replyId })
                );

                return yield* Effect.void;
              }),
            replied: () =>
              Effect.gen(function* acknowledge() {
                yield* mailbox.ack(message);
                yield* save(Journal.cases.acked.make({}));
              }),
            sealed: (state) =>
              Effect.gen(function* deliverReply() {
                yield* mailbox.send(state.envelope);
                policy.limits?.answered(requestId);
                yield* save(Journal.cases.replied.make({}));
              }),
            skipped: () => Effect.void,
            submitted: (state) =>
              Effect.gen(function* settleSubmission() {
                if (stored?._tag === "submitted") {
                  yield* harness.resume(requestId);
                }

                const settled = yield* harness.wait(state.id);

                yield* save(
                  Settlement.guards.Done(settled)
                    ? Journal.cases.answered.make({
                        answer: settled.answer,
                        replyId: state.replyId,
                      })
                    : Journal.cases.unanswered.make({ reason: settled.reason })
                );
              }),
            unanswered: (state) =>
              Effect.gen(function* failedReceipt() {
                yield* mailbox.fail(
                  message,
                  state.reason === "Invalid incoming envelope"
                    ? state.reason
                    : "Agent harness settled unanswered"
                );
                yield* save(
                  Journal.cases.failed.make({ reason: state.reason })
                );
              }),
          })
        );

      while (!terminal(current)) {
        yield* step(current);

        if (held !== undefined) {
          retryAt = Math.min(retryAt ?? held, held);
          break;
        }
      }

      if (
        (held === undefined || unanswered) &&
        !Journal.guards.skipped(current)
      ) {
        processed += 1;
      }
    }

    policy.limits?.drained();

    return { more: false, retryAt };
  },
  Effect.tap(() => AgentHarness.use((harness) => harness.finishCompaction()))
);
