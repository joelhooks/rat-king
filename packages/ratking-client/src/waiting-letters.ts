import * as Defs from "@rat-king/lexicon/defs";
import type {
  ConsumeOptions,
  MailboxClientError,
  OpenedMessage,
  RatKingMailbox,
} from "@rat-king/mailbox-client";
import { Clock, Effect, Option, Result, Schema } from "effect";

import {
  forgetRecord,
  lookupDid,
  quarantineRecords,
  recordOf,
  saveRecord,
} from "./quarantine.ts";
import type { QuarantineRecordValue, Recovery } from "./quarantine.ts";
import type { Trouble, UnopenedNotice } from "./unopened-notice.ts";
import { answered } from "./unopened.ts";

export const SWEEP_MS = 30_000;

export const LOOKUPS_PER_SWEEP = 8;

export const WAITING_LIMIT = 150;

const LOOKUP_WAIT_CAP_MS = 600_000;

export const lookupWait = (failures: number) =>
  Math.min(LOOKUP_WAIT_CAP_MS, SWEEP_MS * 2 ** (failures - 1));

type Offer = Parameters<NonNullable<ConsumeOptions["beside"]>>[0];

interface Sender {
  readonly letters: Map<number, QuarantineRecordValue>;
  due: number;
  failures: number;
}

const leaseGone = (failure: MailboxClientError) =>
  failure.error === "LeaseMismatch" || failure.error === "LeaseExpired";

const troubleOf = (failure: MailboxClientError): Trouble =>
  failure.error === "UnknownSigningKey" ? "unknown" : "damaged";

const lookedUp = (failure: MailboxClientError) =>
  `Unauthorized sender signing key; sender document lookup: ${failure.reason}`;

export const waitingLetters = (options: {
  readonly dir: string;
  readonly list: (typeof RatKingMailbox.Service)["list"];
  readonly name: string;
  readonly notice: Pick<UnopenedNotice, "forget" | "tell">;
  readonly recovery: Recovery;
}) => {
  const { dir, list, name, notice, recovery } = options;
  const senders = new Map<string, Sender>();
  let directoryAnswers = true;

  const waits = (seq: number) =>
    [...senders.values()].some(({ letters }) => letters.has(seq));

  const waiting = () =>
    [...senders.values()].reduce((sum, { letters }) => sum + letters.size, 0);

  const save = saveRecord(dir, waits);

  const wait = (record: QuarantineRecordValue, due: number) => {
    const did = record.lookupDid ?? record.senderDid;

    const sender = senders.get(did) ?? {
      due,
      failures: 0,
      letters: new Map<number, QuarantineRecordValue>(),
    };

    sender.letters.set(record.seq, record);
    senders.set(did, sender);
  };

  const lookUp = Effect.fn("RatKing.lookUpWaitingSender")(function* lookUp(
    did: string
  ) {
    const looked = yield* recovery.refresh(did).pipe(Effect.result);
    directoryAnswers = Result.isSuccess(looked) || answered(looked.failure);

    return looked;
  });

  const setAside = Effect.fn("RatKing.setAside")(function* setAside(
    event: Defs.MessageEventValue,
    reason: string,
    trouble: Trouble
  ) {
    const record = yield* recordOf(event, reason);

    yield* Effect.logWarning(
      "Rat King reader set aside a message it could not open",
      { name, reason, seq: event.seq }
    );

    const saved = yield* save(record);
    yield* notice.tell(record, trouble);

    return { record, saved };
  });

  const keepForLater = Effect.fn("RatKing.keepForLater")(function* keepForLater(
    event: Defs.MessageEventValue,
    reason: string,
    offerAgain: Effect.Effect<void, MailboxClientError>
  ) {
    if (waiting() >= WAITING_LIMIT) {
      yield* Effect.logWarning(
        "Rat King reader has too many messages waiting for a sender lookup; the mailbox offers this one again at the next start",
        { name, seq: event.seq }
      );
      yield* offerAgain;

      return;
    }

    const { record, saved } = yield* setAside(event, reason, "silent");

    if (!saved) {
      yield* offerAgain;
    }

    wait(record, (yield* Clock.currentTimeMillis) + SWEEP_MS);
  });

  const unopenable = Effect.fn("RatKing.unopenable")(function* unopenable(
    event: Defs.MessageEventValue,
    error: MailboxClientError,
    offerAgain: Effect.Effect<void, MailboxClientError>
  ) {
    if (error.error !== "UnknownSigningKey") {
      yield* setAside(event, error.reason, "damaged");

      return Option.none<OpenedMessage>();
    }

    const did = lookupDid(event);

    if (!directoryAnswers) {
      yield* keepForLater(
        event,
        `${error.reason}; the sender document lookup is waiting`,
        offerAgain
      );

      return Option.none<OpenedMessage>();
    }

    const looked = yield* lookUp(did);

    if (Result.isFailure(looked)) {
      const reason = lookedUp(looked.failure);

      yield* answered(looked.failure)
        ? setAside(event, reason, "unknown")
        : keepForLater(event, reason, offerAgain);

      return Option.none<OpenedMessage>();
    }

    const opened = yield* recovery
      .open(event.envelope, event.receipt)
      .pipe(Effect.result);

    if (Result.isFailure(opened)) {
      yield* setAside(event, opened.failure.reason, troubleOf(opened.failure));

      return Option.none<OpenedMessage>();
    }

    return Option.some(opened.success);
  });

  const fetch = (record: QuarantineRecordValue) =>
    list({ afterSeq: record.seq - 1, limit: 1 }).pipe(
      Effect.map(({ events }) =>
        Option.fromNullishOr(
          events
            .filter(Schema.is(Defs.MessageEvent))
            .find(
              ({ receipt, seq }) =>
                seq === record.seq &&
                receipt.message.messageId === record.messageId &&
                receipt.message.senderDid === record.senderDid
            )
        )
      ),
      Effect.catchIf(
        (failure) => failure.error === "InvalidCursor",
        () => Effect.succeedNone
      )
    );

  const retryLetter = Effect.fn("RatKing.retryLetter")(function* retryLetter(
    offer: Offer,
    record: QuarantineRecordValue
  ) {
    const event = yield* fetch(record);

    if (Option.isNone(event)) {
      yield* notice.tell(record, "gone");

      return;
    }

    const opened = yield* recovery
      .open(event.value.envelope, event.value.receipt)
      .pipe(Effect.result);

    if (Result.isFailure(opened)) {
      yield* save({ ...record, reason: opened.failure.reason });
      yield* notice.tell(record, troubleOf(opened.failure));

      return;
    }

    const outcome = yield* offer(event.value);

    if (outcome !== "unopenable") {
      notice.forget(record);
      yield* forgetRecord(dir, record.seq);
      yield* Effect.logInfo(
        "Rat King reader opened a message it had set aside",
        {
          name,
          outcome,
          seq: record.seq,
        }
      );
    }
  });

  const retrySender = Effect.fn("RatKing.retrySender")(function* retrySender(
    offer: Offer,
    did: string,
    sender: Sender
  ) {
    const looked = yield* lookUp(did);
    const silent = Result.isFailure(looked) && !answered(looked.failure);

    if (!silent) {
      for (const record of [...sender.letters.values()].toSorted(
        (left, right) => left.seq - right.seq
      )) {
        const retried = yield* (
          Result.isFailure(looked)
            ? save({ ...record, reason: lookedUp(looked.failure) }).pipe(
                Effect.andThen(notice.tell(record, "unknown"))
              )
            : retryLetter(offer, record)
        ).pipe(Effect.result);

        if (Result.isSuccess(retried)) {
          sender.letters.delete(record.seq);
        } else if (leaseGone(retried.failure)) {
          return yield* retried.failure;
        } else {
          yield* Effect.logWarning(
            "Rat King reader could not take in a message it had set aside; it tries again",
            { name, reason: retried.failure.reason, seq: record.seq }
          );
        }
      }
    }

    if (sender.letters.size === 0) {
      senders.delete(did);
    } else {
      if (silent) {
        yield* Effect.forEach(
          sender.letters.values(),
          (record) => notice.tell(record, "silent"),
          { discard: true }
        );
      }

      sender.failures = silent ? sender.failures + 1 : 0;
      sender.due =
        (yield* Clock.currentTimeMillis) +
        lookupWait(Math.max(1, sender.failures));
    }

    return yield* Effect.void;
  });

  const beside = Effect.fn("RatKing.retryWaitingLetters")(
    function* retryWaitingLetters(offer: Offer) {
      const start = yield* Clock.currentTimeMillis;

      for (const record of yield* quarantineRecords(dir)) {
        wait(record, start);
      }

      const sweep = Effect.gen(function* sweep() {
        const now = yield* Clock.currentTimeMillis;

        yield* Effect.forEach(
          [...senders]
            .filter(([, { due }]) => due <= now)
            .toSorted(([, left], [, right]) => left.due - right.due)
            .slice(0, LOOKUPS_PER_SWEEP),
          ([did, sender]) => retrySender(offer, did, sender),
          { concurrency: LOOKUPS_PER_SWEEP, discard: true }
        );
      });

      return yield* sweep.pipe(
        Effect.andThen(Effect.sleep(SWEEP_MS)),
        Effect.forever
      );
    }
  );

  return { beside, unopenable };
};
