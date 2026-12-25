import type * as Defs from "@rat-king/lexicon/defs";
import type {
  MailboxClientError,
  OpenedMessage,
} from "@rat-king/mailbox-client";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Schema,
} from "effect";

import { writePrivateJson } from "./directory.ts";

export const QuarantineRecord = Schema.Struct({
  at: Schema.String,
  messageId: Schema.String,
  reason: Schema.String,
  senderDid: Schema.String,
  seq: Schema.Int,
});

export type QuarantineRecordValue = typeof QuarantineRecord.Type;

export interface Quarantined {
  readonly count: number;
  readonly latest: Option.Option<QuarantineRecordValue>;
}

export interface Recovery {
  readonly refresh: (did: string) => Effect.Effect<unknown, MailboxClientError>;
  readonly open: (
    envelope: Defs.EncryptedEnvelopeValue,
    receipt?: Defs.ReceiptValue
  ) => Effect.Effect<OpenedMessage, MailboxClientError>;
}

export const QUARANTINE_LIMIT = 200;

const Entry = Schema.String.check(Schema.isPattern(/^\d+\.json$/u));

const recordJson = Schema.fromJsonString(QuarantineRecord);

const seqOf = (entry: string) => Number(entry.slice(0, -".json".length));

export const quarantined = Effect.fn("RatKing.quarantined")(
  function* quarantined(dir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const entries = (yield* fs
      .readDirectory(dir)
      .pipe(Effect.orElseSucceed((): string[] => []))).filter(Schema.is(Entry));

    const [newest] = entries.toSorted(
      (left, right) => seqOf(right) - seqOf(left)
    );

    const latest =
      newest === undefined
        ? Option.none()
        : yield* fs
            .readFileString(path.join(dir, newest))
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(recordJson)),
              Effect.option
            );

    return { count: entries.length, latest } satisfies Quarantined;
  }
);

const trim = Effect.fn("RatKing.trimQuarantine")(function* trim(
  dir: string,
  written: number
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const older = (yield* fs.readDirectory(dir))
    .filter(Schema.is(Entry))
    .filter((entry) => seqOf(entry) !== written)
    .toSorted((left, right) => seqOf(right) - seqOf(left))
    .slice(QUARANTINE_LIMIT - 1);

  yield* Effect.forEach(older, (entry) => fs.remove(path.join(dir, entry)), {
    discard: true,
  });
});

export const quarantine = (dir: string) =>
  Effect.fn("RatKing.quarantine")(
    function* quarantineMessage(event: Defs.MessageEventValue, reason: string) {
      const path = yield* Path.Path;
      const now = yield* Clock.currentTimeMillis;

      const json = yield* Schema.encodeEffect(recordJson)({
        at: DateTime.formatIso(DateTime.makeUnsafe(now)),
        messageId: event.receipt.message.messageId,
        reason,
        senderDid: event.envelope.aad.senderDid,
        seq: event.seq,
      });

      yield* writePrivateJson(path.join(dir, `${event.seq}.json`), json);
      yield* trim(dir, event.seq);
    },
    Effect.tapError(() =>
      Effect.logWarning("Rat King quarantine record not written")
    ),
    (written) => Effect.ignore(written)
  );

export const recover = (dir: string, recovery: Recovery) =>
  Effect.fn("RatKing.recover")(function* recoverOrQuarantine(
    event: Defs.MessageEventValue,
    error: MailboxClientError
  ) {
    const retried = yield* recovery
      .refresh(event.envelope.aad.senderDid)
      .pipe(
        Effect.andThen(recovery.open(event.envelope, event.receipt)),
        Effect.result
      );

    if (Result.isSuccess(retried)) {
      return Option.some(retried.success);
    }

    yield* quarantine(dir)(
      event,
      `${error.reason}; sender document lookup: ${retried.failure.reason}`
    );

    return Option.none<OpenedMessage>();
  });
