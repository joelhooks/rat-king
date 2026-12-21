import type * as Defs from "@rat-king/lexicon/defs";
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Metric,
  Option,
  Path,
  Schema,
} from "effect";
import { forEach } from "effect/Effect";

import { withLock } from "./lock.ts";

const DAY = 86_400_000;

const SEGMENT = /^(?<day>\d+)-(?<index>\d+)\.jsonl$/u;

const encoder = new TextEncoder();

export const retention = { days: 14, segmentBytes: 1024 * 1024, segments: 32 };

export const senderSession = Context.Reference<Option.Option<string>>(
  "RatKing.SenderSession",
  { defaultValue: Option.none<string> }
);

export const writeGaps = Metric.counter("ratking_receipt_write_gaps_total", {
  incremental: true,
});

const Receipt = Schema.Struct({
  acceptedAt: Schema.Int,
  ackedAt: Schema.Union([Schema.Int, Schema.Literal("unknown")]),
  from: Schema.String,
  id: Schema.String,
  recipientGeneration: Schema.Union([Schema.Int, Schema.Literal("unknown")]),
  senderSession: Schema.String,
  seq: Schema.Int,
  to: Schema.String,
});

export type ReceiptRow = typeof Receipt.Type;

const json = Schema.fromJsonString(Receipt);

const decode = Schema.decodeUnknownEffect(json);

const encode = Schema.encodeEffect(json);

interface Destination {
  readonly from: string;
  readonly to: string;
  readonly senderSession: string;
}

export const admission = (
  { from, to, senderSession: session }: Destination,
  receipt: Defs.ReceiptValue,
  now: number
): ReceiptRow => {
  const recorded = Date.parse(receipt.recordedAt ?? "");
  const known = Number.isFinite(recorded);

  return {
    acceptedAt: known && receipt.state === "accepted" ? recorded : now,
    ackedAt: known && receipt.state === "acked" ? recorded : "unknown",
    from,
    id: receipt.message.messageId,
    recipientGeneration: Schema.is(Schema.Int)(receipt.recipientGeneration)
      ? receipt.recipientGeneration
      : "unknown",
    senderSession: session,
    seq: receipt.seq,
    to,
  };
};

class LedgerError extends Schema.TaggedError<LedgerError>()("LedgerError", {
  reason: Schema.String,
}) {}

interface Segment {
  readonly day: number;
  readonly index: number;
  readonly file: string;
}

const privateLedger = <A, E, R>(
  state: string,
  use: (
    directory: string,
    segments: Segment[],
    day: number
  ) => Effect.Effect<A, E, R>,
  limits: typeof retention
) =>
  Effect.gen(function* ledger() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(state, "receipts");

    return yield* withLock(
      directory,
      "ledger",
      Effect.gen(function* locked() {
        yield* fs.chmod(directory, 0o700);
        const day = Math.floor((yield* Clock.currentTimeMillis) / DAY);
        const segments: Segment[] = [];

        for (const name of yield* fs.readDirectory(directory)) {
          const match = SEGMENT.exec(name)?.groups;

          if (match === undefined) {
            continue;
          }

          const file = path.join(directory, name);
          const created = Number(match.day);

          if (created <= day - limits.days) {
            yield* fs.remove(file);
          } else {
            segments.push({ day: created, file, index: Number(match.index) });
          }
        }

        segments.sort((a, b) => a.day - b.day || a.index - b.index);

        return yield* use(directory, segments, day);
      }),
      { retryMs: 5, waitMs: 500 }
    );
  });

const same = (a: ReceiptRow, b: ReceiptRow) =>
  a.id === b.id && a.from === b.from && a.to === b.to;

const committedLines = (text: string) => text.split("\n").slice(0, -1);

const alreadyRecorded = Effect.fn("ReceiptLedger.alreadyRecorded")(
  function* alreadyRecorded(
    segments: readonly Segment[],
    row: ReceiptRow,
    queuedAt: number
  ) {
    const fs = yield* FileSystem.FileSystem;

    for (const segment of segments.toReversed()) {
      if (segment.day < Math.floor(queuedAt / DAY)) {
        break;
      }

      const text = yield* fs.readFileString(segment.file);

      if (text.includes(row.id)) {
        for (const line of committedLines(text)) {
          if (line.includes(row.id) && same(yield* decode(line), row)) {
            return true;
          }
        }
      }
    }

    return false;
  }
);

const append = Effect.fn("ReceiptLedger.append")(function* append(
  directory: string,
  segments: Segment[],
  day: number,
  bytes: Uint8Array,
  limits: typeof retention
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const today = segments.findLast((segment) => segment.day === day);

  const size =
    today === undefined ? 0 : Number((yield* fs.stat(today.file)).size);

  const rotate =
    today === undefined || size + bytes.length > limits.segmentBytes;

  const file = rotate
    ? path.join(directory, `${day}-${(today?.index ?? -1) + 1}.jsonl`)
    : today.file;

  if (rotate) {
    for (const expired of segments.slice(
      0,
      Math.max(0, segments.length + 1 - limits.segments)
    )) {
      yield* fs.remove(expired.file);
    }
  }

  const handle = yield* fs.open(file, { flag: "a+", mode: 0o600 });
  yield* fs.chmod(file, 0o600);

  if (!rotate && size > 0) {
    const tail = yield* handle.readAlloc(1, { position: BigInt(size - 1) });

    if (Option.isSome(tail) && tail.value[0] !== 10) {
      const torn = yield* fs.readFile(file);
      yield* handle.truncate(torn.lastIndexOf(10) + 1);
    }
  }

  yield* handle.writeAll(bytes);
  yield* handle.sync;

  if (rotate) {
    const parent = yield* fs.open(directory);
    yield* parent.sync;
  }
}, Effect.scoped);

export const recordReceipt = (
  state: string,
  row: ReceiptRow,
  queuedAt?: number,
  limits = retention
) =>
  privateLedger(
    state,
    (directory, segments, day) =>
      Effect.gen(function* record() {
        const bytes = encoder.encode(`${yield* encode(row)}\n`);

        if (bytes.length > limits.segmentBytes) {
          return yield* new LedgerError({
            reason: "Receipt exceeds segment capacity",
          });
        }

        if (
          queuedAt !== undefined &&
          (yield* alreadyRecorded(segments, row, queuedAt))
        ) {
          return yield* Effect.void;
        }

        return yield* append(directory, segments, day, bytes, limits);
      }),
    limits
  ).pipe(
    Effect.tapError((failure) =>
      Effect.gen(function* gap() {
        yield* Metric.update(writeGaps, 1);
        yield* Effect.logWarning("Rat King receipt write gap", {
          from: row.from,
          id: row.id,
          reason: failure._tag,
          to: row.to,
          writeGaps: 1,
        });
      })
    ),
    Effect.ignore
  );

interface Query {
  readonly from: string;
  readonly since?: number | undefined;
  readonly to?: string | undefined;
}

export const readReceipts = (state: string, query: Query, limits = retention) =>
  Effect.gen(function* read() {
    const fs = yield* FileSystem.FileSystem;

    const snapshot = yield* privateLedger(
      state,
      (_, segments) => forEach(segments, ({ file }) => fs.readFileString(file)),
      limits
    );

    const rows = new Map<string, ReceiptRow>();

    for (const segment of snapshot) {
      for (const line of committedLines(segment)) {
        const row = yield* decode(line);

        if (
          row.from !== query.from ||
          (query.to !== undefined && query.to !== row.to)
        ) {
          continue;
        }

        const key = JSON.stringify([row.id, row.to]);

        if (!rows.has(key) && row.acceptedAt >= (query.since ?? 0)) {
          rows.set(key, row);
        }
      }
    }

    return [...rows.values()];
  });
