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
  lookupDid: Schema.optionalKey(Schema.String),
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

export const lookupDid = (event: Defs.MessageEventValue) =>
  event.receipt.via?.deskDid ?? event.envelope.aad.senderDid;

export const quarantineRecords = Effect.fn("RatKing.quarantineRecords")(
  function* quarantineRecords(dir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const entries = (yield* fs
      .readDirectory(dir)
      .pipe(Effect.orElseSucceed((): string[] => []))).filter(Schema.is(Entry));

    const read = yield* Effect.forEach(
      entries,
      (entry) =>
        fs
          .readFileString(path.join(dir, entry))
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(recordJson)),
            Effect.option
          ),
      { concurrency: 1 }
    );

    return read.flatMap((record) => Option.toArray(record));
  }
);

export const forgetRecord = Effect.fn("RatKing.forgetQuarantineRecord")(
  function* forgetRecord(dir: string, seq: number) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    yield* fs.remove(path.join(dir, `${seq}.json`), { force: true });
  },
  (removed) =>
    removed.pipe(
      Effect.tapError(() =>
        Effect.logWarning("Rat King quarantine record not removed")
      ),
      Effect.ignore
    )
);

const trim = Effect.fn("RatKing.trimQuarantine")(function* trim(
  dir: string,
  written: number,
  waits: (seq: number) => boolean
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const older = (yield* fs.readDirectory(dir))
    .filter(Schema.is(Entry))
    .filter((entry) => seqOf(entry) !== written)
    .toSorted(
      (left, right) =>
        Number(waits(seqOf(right))) - Number(waits(seqOf(left))) ||
        seqOf(right) - seqOf(left)
    )
    .slice(QUARANTINE_LIMIT - 1);

  yield* Effect.forEach(older, (entry) => fs.remove(path.join(dir, entry)), {
    discard: true,
  });
});

export const recordOf = (event: Defs.MessageEventValue, reason: string) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now): QuarantineRecordValue => {
      const { senderDid } = event.envelope.aad;
      const did = lookupDid(event);

      const record = {
        at: DateTime.formatIso(DateTime.makeUnsafe(now)),
        messageId: event.receipt.message.messageId,
        reason,
        senderDid,
        seq: event.seq,
      };

      return did === senderDid ? record : { ...record, lookupDid: did };
    })
  );

export const saveRecord = (
  dir: string,
  waits: (seq: number) => boolean = () => false
) =>
  Effect.fn("RatKing.saveQuarantineRecord")(
    function* save(record: QuarantineRecordValue) {
      const path = yield* Path.Path;
      const json = yield* Schema.encodeEffect(recordJson)(record);

      yield* writePrivateJson(path.join(dir, `${record.seq}.json`), json);
      yield* trim(dir, record.seq, waits);
    },
    (written) =>
      written.pipe(
        Effect.tapError(() =>
          Effect.logWarning("Rat King quarantine record not written")
        ),
        Effect.isSuccess
      )
  );

export const quarantine = (dir: string) =>
  Effect.fn("RatKing.quarantine")(function* quarantineMessage(
    event: Defs.MessageEventValue,
    reason: string
  ) {
    yield* saveRecord(dir)(yield* recordOf(event, reason));
  });

export const recover = (dir: string, recovery: Recovery) =>
  Effect.fn("RatKing.recover")(function* recoverOrQuarantine(
    event: Defs.MessageEventValue,
    error: MailboxClientError
  ) {
    const retried = yield* recovery
      .refresh(lookupDid(event))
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
