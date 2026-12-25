import type * as Defs from "@rat-king/lexicon/defs";
import { MailboxClientError } from "@rat-king/mailbox-client";
import type { OpenedMessage } from "@rat-king/mailbox-client";
import { Duration, Effect, Option, Result, Schedule } from "effect";

import { quarantine } from "./quarantine.ts";
import type { Recovery } from "./quarantine.ts";

const LOOKUP_DELAY_CAP_MS = 30_000;

export const LOOKUP_RETRIES = 15;

export const PATIENT_SENDERS = 3;

const lookupRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Math.min(LOOKUP_DELAY_CAP_MS, Duration.toMillis(duration)))
  ),
  Schedule.upTo({ times: LOOKUP_RETRIES })
);

const answered = (failure: MailboxClientError) =>
  failure.status === 404 || failure.error === "InvalidPeerDocument";

export const setUnopenedAside = (options: {
  readonly dir: string;
  readonly name: string;
  readonly recovery: Recovery;
  readonly rejects: (failure: MailboxClientError) => boolean;
}) => {
  const { dir, name, recovery, rejects } = options;
  const gaveUpOn = new Set<string>();
  let directoryAnswers = true;

  const lookUp = Effect.fn("RatKing.lookUpSender")(function* lookUp(
    did: string
  ) {
    const patient =
      directoryAnswers && !gaveUpOn.has(did) && gaveUpOn.size < PATIENT_SENDERS;

    let warned = false;

    return yield* recovery.refresh(did).pipe(
      Effect.tapError((failure) => {
        if (!patient || warned || answered(failure)) {
          return Effect.void;
        }

        warned = true;

        return Effect.logWarning(
          "Rat King reader could not look up a sender; later mail waits while it retries",
          { name, reason: failure.reason, status: failure.status }
        );
      }),
      Effect.retry({
        schedule: lookupRetry,
        while: (failure) => patient && !answered(failure),
      }),
      Effect.tap(() =>
        Effect.sync(() => {
          directoryAnswers = true;
          gaveUpOn.delete(did);
        })
      ),
      Effect.tapError((failure) =>
        Effect.sync(() => {
          directoryAnswers = answered(failure);

          if (!directoryAnswers) {
            gaveUpOn.add(did);
          }
        })
      ),
      Effect.mapError((failure) =>
        failure.status === 404
          ? new MailboxClientError({
              error: "UnknownSender",
              reason: "Sender is not in the mailbox directory",
            })
          : failure
      )
    );
  });

  const lookUpAndOpen = Effect.fn("RatKing.lookUpAndOpen")(
    function* lookUpAndOpen(event: Defs.MessageEventValue) {
      yield* lookUp(event.receipt.via?.deskDid ?? event.envelope.aad.senderDid);

      return yield* recovery.open(event.envelope, event.receipt).pipe(
        Effect.catchIf(
          (failure) => failure.error === "UnknownSigningKey",
          () =>
            new MailboxClientError({
              error: "InvalidSignature",
              reason: "Unauthorized sender signing key",
            })
        )
      );
    }
  );

  return Effect.fn("RatKing.setUnopenedAside")(function* setAside(
    event: Defs.MessageEventValue,
    error: MailboxClientError,
    offerAgain: Effect.Effect<void, MailboxClientError>
  ) {
    const opened = yield* (
      error.error === "UnknownSigningKey"
        ? lookUpAndOpen(event)
        : Effect.fail(error)
    ).pipe(Effect.result);

    if (Result.isSuccess(opened)) {
      return Option.some(opened.success);
    }

    const { failure } = opened;

    if (rejects(failure)) {
      return yield* failure;
    }

    if (error.error === "UnknownSigningKey" && !directoryAnswers) {
      yield* offerAgain;
    }

    yield* quarantine(dir)(event, failure.reason);
    yield* Effect.logWarning(
      "Rat King reader set aside a message it could not open",
      { name, reason: failure.reason, seq: event.seq }
    );

    return Option.none<OpenedMessage>();
  });
};
