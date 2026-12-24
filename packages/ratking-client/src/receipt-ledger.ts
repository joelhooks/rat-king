import type * as Defs from "@rat-king/lexicon/defs";
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Metric,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import type { PlatformError } from "effect/PlatformError";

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

export const Receipt = Schema.Struct({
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

const decode = Schema.decodeOption(json);

const encode = Schema.encodeEffect(json);

const frame = (line: string) => {
  const start = line.lastIndexOf("\t");

  return { row: decode(start > 0 ? line.slice(start) : line), torn: start > 0 };
};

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

const missing = (error: PlatformError) =>
  Predicate.isTagged(error.reason, "NotFound");

const list = Effect.fn("ReceiptLedger.list")(function* list(directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const segments: Segment[] = [];

  const names = yield* fs
    .readDirectory(directory)
    .pipe(Effect.catchIf(missing, () => Effect.succeed([])));

  for (const name of names) {
    const match = SEGMENT.exec(name)?.groups;

    if (match !== undefined && Number.isSafeInteger(Number(match.index))) {
      segments.push({
        day: Number(match.day),
        file: path.join(directory, name),
        index: Number(match.index),
      });
    }
  }

  return segments.toSorted((a, b) => b.day - a.day || b.index - a.index);
});

const prune = Effect.fn("ReceiptLedger.prune")(function* prune(
  segments: readonly Segment[],
  day: number,
  limits: typeof retention
) {
  const fs = yield* FileSystem.FileSystem;
  const kept: Segment[] = [];
  let bytes = 0;
  const cap = limits.segmentBytes * limits.segments;

  for (const segment of segments) {
    const size = yield* fs.stat(segment.file).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.catchIf(missing, () => Effect.succeed(-1))
    );

    if (size < 0) {
      continue;
    }

    bytes += size;

    if (
      segment.day <= day - limits.days ||
      kept.length >= limits.segments ||
      (bytes > cap && kept.length > 0)
    ) {
      yield* fs
        .remove(segment.file)
        .pipe(Effect.catchIf(missing, () => Effect.void));
    } else {
      kept.push(segment);
    }
  }

  return kept;
});

const same = (a: ReceiptRow, b: ReceiptRow) =>
  a.id === b.id && a.from === b.from && a.to === b.to;

const contents = (fs: FileSystem.FileSystem, file: string) =>
  fs
    .readFileString(file)
    .pipe(Effect.catchIf(missing, () => Effect.succeed("")));

const syncFile = Effect.fn("ReceiptLedger.syncFile")(function* syncFile(
  file: string
) {
  const fs = yield* FileSystem.FileSystem;
  const handle = yield* fs.open(file);
  yield* handle.sync;
}, Effect.scoped);

const alreadyRecorded = Effect.fn("ReceiptLedger.alreadyRecorded")(
  function* alreadyRecorded(
    segments: readonly Segment[],
    row: ReceiptRow,
    queuedAt: number
  ) {
    const fs = yield* FileSystem.FileSystem;

    for (const segment of segments) {
      if (segment.day < Math.floor(queuedAt / DAY)) {
        break;
      }

      const text = yield* contents(fs, segment.file);

      if (!text.includes(row.id)) {
        continue;
      }

      for (const line of text.split("\n").slice(0, -1)) {
        if (
          line.includes(row.id) &&
          Option.exists(frame(line).row, (prior) => same(prior, row))
        ) {
          yield* syncFile(segment.file);

          return true;
        }
      }
    }

    return false;
  }
);

const append = Effect.fn("ReceiptLedger.append")(function* append(
  file: string,
  bytes: Uint8Array,
  limit: number
) {
  const fs = yield* FileSystem.FileSystem;
  const handle = yield* fs.open(file, { flag: "a+", mode: 0o600 });
  const info = yield* handle.stat;
  const size = Number(info.size);

  if (size + bytes.length > limit) {
    return false;
  }

  if (size > 0) {
    const tail = yield* handle.readAlloc(1, { position: BigInt(size - 1) });

    if (Option.isNone(tail) || tail.value[0] !== 10) {
      return false;
    }
  }

  if (info.mode % 0o1000 !== 0o600) {
    yield* fs.chmod(file, 0o600);
  }

  const written = yield* handle.write(bytes);

  if (written !== bytes.length) {
    return yield* new LedgerError({ reason: "Short receipt write" });
  }

  yield* handle.sync;

  if (Option.contains((yield* handle.stat).nlink, 0n)) {
    return yield* new LedgerError({ reason: "Segment evicted during append" });
  }

  return true;
}, Effect.scoped);

export const recordReceipt = (
  state: string,
  row: ReceiptRow,
  queuedAt?: number,
  limits = retention
) =>
  Effect.gen(function* record() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(state, "receipts");
    const day = Math.floor((yield* Clock.currentTimeMillis) / DAY);
    const bytes = encoder.encode(`\t${yield* encode(row)}\n`);

    if (bytes.length > Math.min(4096, limits.segmentBytes)) {
      return yield* new LedgerError({ reason: "Receipt exceeds row capacity" });
    }

    yield* fs.makeDirectory(directory, { mode: 0o700, recursive: true });
    yield* fs.chmod(directory, 0o700);
    const segments = yield* list(directory);

    if (
      queuedAt !== undefined &&
      (yield* alreadyRecorded(segments, row, queuedAt))
    ) {
      yield* syncFile(directory);

      return true;
    }

    const today = segments.find((segment) => segment.day === day);
    let index = today?.index ?? 0;

    while (
      !(yield* append(
        path.join(directory, `${day}-${index}.jsonl`),
        bytes,
        limits.segmentBytes
      ))
    ) {
      if (!Number.isSafeInteger(index + 1)) {
        return yield* new LedgerError({ reason: "Invalid segment index" });
      }

      index += 1;
    }

    const current = index === today?.index ? segments : yield* list(directory);
    yield* prune(current, day, limits);
    yield* syncFile(directory);

    return true;
  }).pipe(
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
    Effect.orElseSucceed(() => false)
  );

export const hasReceipt = Effect.fn("ReceiptLedger.hasReceipt")(
  function* hasReceipt(state: string, from: string, id: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const segments = yield* list(path.join(state, "receipts"));

    for (const segment of segments) {
      const text = yield* fs.readFileString(segment.file);

      if (!text.includes(id)) {
        continue;
      }

      const lines = text.split("\n");

      for (const [index, line] of lines.entries()) {
        if (!line.includes(id)) {
          continue;
        }

        const { row, torn } = frame(line);

        if (torn || Option.isNone(row) || index === lines.length - 1) {
          return yield* new LedgerError({ reason: "Corrupt receipt frame" });
        }

        if (row.value.id === id && row.value.from === from) {
          return true;
        }
      }
    }

    return false;
  }
);

interface Query {
  readonly from: string;
  readonly since?: number | undefined;
  readonly to?: string | undefined;
}

export const scanReceipts = Effect.fn("ReceiptLedger.scan")(
  function* scanReceipts(
    state: string,
    query: Query,
    limits: typeof retention = retention
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(state, "receipts");
    const day = Math.floor((yield* Clock.currentTimeMillis) / DAY);
    const segments = yield* prune(yield* list(directory), day, limits);
    const rows = new Map<string, ReceiptRow>();
    let skipped = 0;

    for (const segment of segments.toReversed()) {
      const lines = (yield* contents(fs, segment.file)).split("\n");

      if (lines.pop() !== "") {
        skipped += 1;
      }

      for (const line of lines) {
        const { row: decoded, torn } = frame(line);

        if (torn) {
          skipped += 1;
        }

        if (Option.isNone(decoded)) {
          skipped += 1;
          continue;
        }

        const row = decoded.value;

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

    return { receipts: [...rows.values()], skipped };
  }
);

export const readReceipts = (state: string, query: Query, limits = retention) =>
  scanReceipts(state, query, limits).pipe(
    Effect.map(({ receipts }) => receipts)
  );
