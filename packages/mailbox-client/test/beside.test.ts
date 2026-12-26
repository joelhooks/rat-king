import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import {
  Clock,
  DateTime,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
  Stream,
} from "effect";
import { expect } from "vitest";

import { recipientDid, sealed } from "../../envelope/test/helpers.ts";
import { consume } from "../src/consume.ts";
import { MailboxClientError } from "../src/error.ts";
import { RatKingMailbox } from "../src/mailbox.ts";
import { tid } from "../src/tid.ts";

const Answer = Schema.Literals(["expired", "handled", "settled", "unopenable"]);

const Count = Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 }));

it.effect.prop(
  "letters offered beside the stream are taken in one at a time with the stream's, never twice, are told apart by their mark, answer what became of them, come again after their handling failed, and a lease lost on one ends the reader the same way as on a letter from the stream",
  {
    answers: Schema.Array(Answer).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(5)
    ),
    leaseLost: Schema.Boolean,
    streamed: Count,
  },
  ({ answers, leaseLost, streamed }) =>
    Effect.gen(function* prove() {
      const sample = yield* sealed();
      const now = yield* Clock.currentTimeMillis;

      const lease = yield* Schema.decodeUnknownEffect(Lease.Main)({
        did: recipientDid,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 300_000)),
        generation: 1,
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#pi",
          sessionId: "beside",
        },
        leaseId: "3mxcx45mn7sex",
      });

      const eventAt = (seq: number) =>
        Schema.decodeUnknownEffect(Schema.toType(Defs.MessageEvent))({
          $type: "sh.mschf.ratking.defs#messageEvent",
          envelope: {
            ...sample.envelope,
            aad: { ...sample.envelope.aad, messageId: tid(now + seq, 0) },
          },
          receipt: {
            message: {
              messageId: tid(now + seq, 0),
              senderDid: sample.envelope.aad.senderDid,
            },
            recipientDid,
            seq,
            state: "accepted",
          },
          seq,
        });

      const late = yield* Effect.forEach(
        answers.map((_answer, index) => index + 1),
        eventAt
      );

      const both = yield* Effect.forEach(
        Array.from(
          { length: streamed },
          (_, index) => answers.length + index + 1
        ),
        eventAt
      );

      const last = yield* eventAt(answers.length + streamed + 1);
      const extra = yield* eventAt(last.seq + 1);

      const answerOf = (id: string) => {
        const at = late.findIndex(
          ({ envelope }) => envelope.aad.messageId === id
        );

        return answers[at];
      };

      const outcomes: string[] = [];
      const handled: (readonly [number, boolean])[] = [];
      const failed = new Set<number>();
      let busy = 0;
      let losing = false;

      const refusals = {
        expired: { error: "InvalidTransition", reason: "Expired message" },
        lost: { error: "LeaseMismatch", reason: "lost" },
        settled: { error: "InvalidTransition", reason: "settled" },
      };

      const mailbox = yield* RatKingMailbox.pipe(
        Effect.provide(
          Layer.mock(RatKingMailbox, {
            ack: () => Effect.succeed({ receipt: last.receipt }),
            deliver: ({ message }) =>
              Effect.suspend(() => {
                const answer = losing ? "lost" : answerOf(message.messageId);

                return answer === "expired" ||
                  answer === "settled" ||
                  answer === "lost"
                  ? Effect.fail(new MailboxClientError(refusals[answer]))
                  : Effect.succeed({ receipt: last.receipt });
              }),
            lease: {
              acquire: () => Effect.succeed(lease),
              release: () => Effect.void,
              renew: () => Effect.succeed(lease),
              resolve: () => Effect.succeed(lease),
            },
            open: (envelope) =>
              answerOf(envelope.aad.messageId) === "unopenable"
                ? Effect.fail(new MailboxClientError({ reason: "unopenable" }))
                : Effect.succeed({
                    body: "mail",
                    senderDid: envelope.aad.senderDid,
                    tid: envelope.aad.messageId,
                    verified: true as const,
                  }),
            watch: () =>
              Stream.make({
                events: [...both, last].map((event) => ({
                  ...event,
                  $type: "sh.mschf.ratking.defs#messageEvent" as const,
                })),
                throughSeq: last.seq,
              }).pipe(Stream.concat(Stream.never)),
          })
        )
      );

      const stopped = new MailboxClientError({ reason: "all offered" });

      const result = yield* consume(
        mailbox,
        recipientDid,
        (_, meta) =>
          Effect.gen(function* handle() {
            busy += 1;
            expect(busy).toBe(1);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            busy -= 1;

            if (meta.late === true && !failed.has(meta.seq)) {
              failed.add(meta.seq);

              return yield* new MailboxClientError({ reason: "busy" });
            }

            handled.push([meta.seq, meta.late === true]);

            return yield* Effect.void;
          }),
        {
          ackOnReturn: false,
          beside: (offer) =>
            Effect.gen(function* offerAll() {
              outcomes.push(
                ...(yield* Effect.forEach(
                  [...late, ...both],
                  (event) =>
                    offer(event).pipe(
                      Effect.retry({
                        times: 1,
                        while: ({ reason }) => reason === "busy",
                      })
                    ),
                  { concurrency: "unbounded" }
                ))
              );

              yield* Effect.yieldNow.pipe(
                Effect.repeat({
                  until: () => handled.some(([seq]) => seq === last.seq),
                })
              );

              if (leaseLost) {
                losing = true;
                yield* offer(extra);
              }

              return yield* stopped;
            }),
          harness: lease.harness,
          onSkip: () => Effect.die("a late letter was reported as skipped"),
          unopenable: () => Effect.succeed(Option.none()),
        }
      ).pipe(Effect.result);

      expect(outcomes).toEqual([
        ...answers,
        ...both.map(() => "handled" as const),
      ]);
      expect(
        [...failed].every((seq) => handled.some(([at]) => at === seq))
      ).toBe(true);
      expect(handled.map(([seq]) => seq).toSorted((a, b) => a - b)).toEqual([
        ...late.flatMap(({ seq }, index) =>
          answers[index] === "handled" ? [seq] : []
        ),
        ...both.map(({ seq }) => seq),
        last.seq,
      ]);
      expect(
        handled.every(
          ([seq, marked]) =>
            both.some((event) => event.seq === seq) ||
            marked === seq <= late.length
        )
      ).toBe(true);
      expect(Result.isFailure(result) && result.failure).toMatchObject(
        leaseLost ? { error: "LeaseRenewalFailed" } : stopped
      );
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 40 } }
);
