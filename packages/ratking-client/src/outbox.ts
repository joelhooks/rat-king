import * as Defs from "@rat-king/lexicon/defs";
import { SendOutcomes } from "@rat-king/mailbox-client";
import type { SendOutcome } from "@rat-king/mailbox-client";
import {
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Random,
  Result,
  Schema,
} from "effect";
import type { PlatformError } from "effect/PlatformError";

import { writePrivateJson } from "./directory.ts";
import { reasonOf } from "./errors.ts";
import type { ProcessProbeValue } from "./process-probe.ts";
import * as Ledger from "./receipt-ledger.ts";

export const OUTBOX_TTL_MS = 2 * 60 * 60 * 1000;

export const IN_FLIGHT_MS = 120_000;

export const FAILED_KEEP = 50;

export const WakeIntent = Schema.Struct({
  critical: Schema.optionalKey(Schema.Boolean),
  resolvedFrom: Schema.optionalKey(Schema.String),
  wakeReason: Schema.Literals(["to", "ask", "reply", "cc", "quiet", "data"]),
  woke: Schema.Boolean,
});

export type WakeIntentValue = typeof WakeIntent.Type;

export const OutboxEntry = Schema.Struct({
  deliverBy: Schema.Int,
  envelope: Defs.EncryptedEnvelope,
  from: Schema.String,
  heldUntil: Schema.Int,
  intent: WakeIntent,
  messageId: Schema.String,
  pendingReceipt: Schema.optionalKey(Ledger.Receipt),
  queuedAt: Schema.Int,
  reason: Schema.String,
  senderDid: Schema.String,
  senderSession: Schema.optionalKey(Schema.String),
  to: Schema.String,
  version: Schema.Literal(1),
});

export type OutboxEntryValue = typeof OutboxEntry.Type;

const EntryJson = Schema.fromJsonString(OutboxEntry);

export const FailureCode = Schema.Literals([
  "Uncertain",
  "Rejected",
  "NotAttempted",
]);

export const FailedEntry = Schema.Struct({
  code: FailureCode,
  failedAt: Schema.Int,
  from: Schema.String,
  messageId: Schema.String,
  queuedAt: Schema.Int,
  reason: Schema.String,
  recipientDid: Schema.String,
  to: Schema.String,
});

export type FailedEntryValue = typeof FailedEntry.Type;

const FailedJson = Schema.fromJsonString(FailedEntry);

export interface OutboxPaths {
  readonly state: string;
  readonly queue: string;
  readonly failed: string;
  readonly settled: string;
  readonly gate: string;
}

export const outboxPaths = (
  path: Path.Path,
  state: string,
  label: string
): OutboxPaths => ({
  failed: path.join(state, "outbox-failed", label),
  gate: path.join(state, "outbox-gate", `${label}.json`),
  queue: path.join(state, "outbox", label),
  settled: path.join(state, "outbox-settled", label),
  state,
});

const pad = (value: number, width: number) =>
  String(Math.max(0, Math.trunc(value))).padStart(width, "0");

export const entryName = (entry: OutboxEntryValue, index: number) =>
  `${pad(entry.queuedAt, 15)}-${pad(index, 3)}-${entry.messageId}.json`;

const CLAIM = ".inflight.";

const visible = (name: string) =>
  name.endsWith(".json") && !name.startsWith(".");

interface Claim {
  readonly base: string;
  readonly pid: number;
  readonly at: number;
}

const claimOf = (name: string): Claim | undefined => {
  const at = name.indexOf(CLAIM);

  if (at <= 0) {
    return undefined;
  }

  const base = name.slice(0, at);
  const [pid, claimedAt] = name.slice(at + CLAIM.length).split(".");

  return visible(base)
    ? { at: Number(claimedAt), base, pid: Number(pid) }
    : undefined;
};

const entries = (directory: string) =>
  Effect.gen(function* listEntries() {
    const fs = yield* FileSystem.FileSystem;

    if (!(yield* fs.exists(directory))) {
      return [];
    }

    return (yield* fs.readDirectory(directory)).toSorted();
  });

const names = (directory: string) =>
  entries(directory).pipe(Effect.map((listed) => listed.filter(visible)));

const claimedNames = (directory: string) =>
  entries(directory).pipe(
    Effect.map((listed) => listed.filter((name) => claimOf(name) !== undefined))
  );

const missing = (failure: PlatformError) =>
  Predicate.isTagged(failure.reason, "NotFound");

const removeQuietly = (file: string) =>
  FileSystem.FileSystem.use((fs) => fs.remove(file)).pipe(
    Effect.catchTag("PlatformError", (failure) =>
      missing(failure) ? Effect.void : Effect.fail(failure)
    )
  );

export const writeEntry = (file: string, entry: OutboxEntryValue) =>
  Schema.encodeEffect(EntryJson)(entry).pipe(
    Effect.flatMap((json) => writePrivateJson(file, json))
  );

export const enqueue = Effect.fn("Outbox.enqueue")(function* enqueue(
  paths: OutboxPaths,
  entry: OutboxEntryValue,
  index: number
) {
  const path = yield* Path.Path;
  const file = path.join(paths.queue, entryName(entry, index));

  yield* writeEntry(file, entry);

  return file;
});

export const park = (file: string, entry: OutboxEntryValue, reason: string) =>
  writeEntry(file, { ...entry, heldUntil: 0, reason });

export const deferReceipt = (
  file: string,
  entry: OutboxEntryValue,
  pendingReceipt: Ledger.ReceiptRow
) =>
  park(file, { ...entry, pendingReceipt }, "Accepted; local receipt pending");

const markerOf = (path: Path.Path, paths: OutboxPaths, base: string) =>
  path.join(paths.settled, path.basename(base));

export const retire = Effect.fn("Outbox.retire")(function* retire(
  paths: OutboxPaths,
  base: string,
  current: string = base
) {
  const path = yield* Path.Path;
  const removed = yield* removeQuietly(current).pipe(Effect.result);

  if (Result.isFailure(removed)) {
    yield* writePrivateJson(
      markerOf(path, paths, base),
      JSON.stringify({ settled: true })
    );
  }
});

const settledMarker = Effect.fn("Outbox.settledMarker")(function* settled(
  paths: OutboxPaths,
  base: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const marker = markerOf(path, paths, base);

  if (!(yield* fs.exists(marker))) {
    return false;
  }

  const removed = yield* removeQuietly(base).pipe(Effect.result);

  if (Result.isSuccess(removed)) {
    yield* removeQuietly(marker).pipe(Effect.ignore);
  }

  return true;
});

const trimFailed = Effect.fn("Outbox.trimFailed")(function* trimFailed(
  directory: string
) {
  const path = yield* Path.Path;
  const listed = yield* names(directory);

  yield* Effect.forEach(
    listed.slice(0, Math.max(0, listed.length - FAILED_KEEP)),
    (name) => removeQuietly(path.join(directory, name)),
    { discard: true }
  );
});

const failEntry = Effect.fn("Outbox.fail")(function* failEntry(
  paths: OutboxPaths,
  base: string,
  current: string,
  record: FailedEntryValue
) {
  const path = yield* Path.Path;

  yield* writePrivateJson(
    path.join(paths.failed, path.basename(base)),
    yield* Schema.encodeEffect(FailedJson)(record)
  );
  yield* retire(paths, base, current);
  yield* trimFailed(paths.failed);

  return record;
});

export interface Listed {
  readonly file: string;
  readonly entry: Result.Result<OutboxEntryValue, string>;
}

const readAll = (directory: string, listed: readonly string[]) =>
  Effect.gen(function* readEntries() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const read = (name: string): Effect.Effect<Listed> => {
      const file = path.join(directory, name);

      return fs.readFileString(file).pipe(
        Effect.flatMap(Schema.decodeEffect(EntryJson)),
        Effect.match({
          onFailure: (failure) => ({
            entry: Result.fail(reasonOf(failure)),
            file,
          }),
          onSuccess: (entry) => ({ entry: Result.succeed(entry), file }),
        })
      );
    };

    return yield* Effect.all(listed.map(read));
  });

export const list = Effect.fn("Outbox.list")(function* list(
  paths: OutboxPaths
) {
  return yield* readAll(paths.queue, yield* names(paths.queue));
});

const claimed = Effect.fn("Outbox.claimed")(function* claimed(
  paths: OutboxPaths
) {
  return yield* readAll(paths.queue, yield* claimedNames(paths.queue));
});

export const count = Effect.fn("Outbox.count")(function* count(
  paths: OutboxPaths
) {
  return (yield* entries(paths.queue)).filter(
    (name) => visible(name) || claimOf(name) !== undefined
  ).length;
});

export const backlog = Effect.fn("Outbox.backlog")(function* backlog(
  paths: OutboxPaths
) {
  const now = yield* Clock.currentTimeMillis;

  if ((yield* claimedNames(paths.queue)).length > 0) {
    return true;
  }

  return (yield* list(paths)).some(
    ({ entry }) =>
      Result.isFailure(entry) ||
      (entry.success.pendingReceipt === undefined &&
        entry.success.heldUntil <= now)
  );
});

const Gate = Schema.fromJsonString(Schema.Struct({ nextAt: Schema.Int }));

export const markFlushed = Effect.fn("Outbox.markFlushed")(
  function* markFlushed(paths: OutboxPaths, floorMs: number) {
    const now = yield* Clock.currentTimeMillis;
    const share = yield* Random.nextBetween(0.5, 1);

    yield* writePrivateJson(
      paths.gate,
      yield* Schema.encodeEffect(Gate)({
        nextAt: now + Math.round(floorMs * share),
      })
    ).pipe(Effect.ignore);
  }
);

export const gateOpen = Effect.fn("Outbox.gateOpen")(function* gateOpen(
  paths: OutboxPaths,
  floorMs: number
) {
  const fs = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;

  const gate = yield* fs
    .readFileString(paths.gate)
    .pipe(Effect.flatMap(Schema.decodeEffect(Gate)), Effect.option);

  if (Option.exists(gate, ({ nextAt }) => now < nextAt)) {
    return false;
  }

  yield* markFlushed(paths, floorMs);

  return true;
});

export interface OutboxSummary {
  readonly failed: number;
  readonly lastFailure: Option.Option<FailedEntryValue>;
  readonly oldestAt: Option.Option<number>;
  readonly queued: number;
}

export const summarize = Effect.fn("Outbox.summarize")(function* summarize(
  paths: OutboxPaths
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const queued = [...(yield* list(paths)), ...(yield* claimed(paths))];
  const failedNames = yield* names(paths.failed);
  const lastName = failedNames.at(-1);

  const lastFailure =
    lastName === undefined
      ? Option.none<FailedEntryValue>()
      : yield* fs
          .readFileString(path.join(paths.failed, lastName))
          .pipe(Effect.flatMap(Schema.decodeEffect(FailedJson)), Effect.option);

  const times = queued.flatMap(({ entry }) =>
    Result.isSuccess(entry) ? [entry.success.queuedAt] : []
  );

  return {
    failed: failedNames.length,
    lastFailure,
    oldestAt:
      times.length === 0 ? Option.none() : Option.some(Math.min(...times)),
    queued: queued.length,
  } satisfies OutboxSummary;
});

export interface FlushReport {
  readonly delivered: readonly OutboxEntryValue[];
  readonly failed: readonly FailedEntryValue[];
  readonly stalled: Option.Option<string>;
  readonly remaining: number;
}

export const emptyReport: FlushReport = {
  delivered: [],
  failed: [],
  remaining: 0,
  stalled: Option.none(),
};

const minutes = (ms: number) => Math.round(ms / 60_000);

const terminalOf = (
  entry: OutboxEntryValue,
  senderDid: string,
  now: number,
  record: (code: FailedEntryValue["code"], reason: string) => FailedEntryValue
) => {
  if (entry.senderDid !== senderDid) {
    return Option.some(
      record(
        "NotAttempted",
        "The sender's identity changed since this message was queued; nothing was sent"
      )
    );
  }

  return now >= entry.deliverBy
    ? Option.some(
        record(
          "Uncertain",
          `Admission not confirmed within ${minutes(entry.deliverBy - entry.queuedAt)} minutes in the outbox: ${entry.reason}`
        )
      )
    : Option.none<FailedEntryValue>();
};

export const reclaimStale = Effect.fn("Outbox.reclaimStale")(
  function* reclaimStale(paths: OutboxPaths, claimant: ProcessProbeValue) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const now = yield* Clock.currentTimeMillis;

    for (const name of yield* claimedNames(paths.queue)) {
      const owner = claimOf(name);

      if (
        owner === undefined ||
        (claimant.alive(owner.pid) &&
          Number.isFinite(owner.at) &&
          now - owner.at <= IN_FLIGHT_MS)
      ) {
        continue;
      }

      yield* fs
        .rename(
          path.join(paths.queue, name),
          path.join(paths.queue, owner.base)
        )
        .pipe(
          Effect.catchTag("PlatformError", (failure) =>
            missing(failure) ? Effect.void : Effect.fail(failure)
          )
        );
    }
  }
);

const claim = Effect.fn("Outbox.claim")(function* claim(
  file: string,
  claimant: ProcessProbeValue
) {
  const fs = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;
  const target = `${file}${CLAIM}${claimant.pid}.${now}`;

  return yield* fs.rename(file, target).pipe(
    Effect.as(Option.some(target)),
    Effect.catchTag("PlatformError", (failure) =>
      missing(failure)
        ? Effect.succeed(Option.none<string>())
        : Effect.fail(failure)
    )
  );
});

const waits = (
  entry: OutboxEntryValue,
  senderDid: string,
  now: number,
  stalled: Option.Option<string>
) =>
  entry.heldUntil > now ||
  (entry.pendingReceipt === undefined &&
    Option.isSome(stalled) &&
    entry.senderDid === senderDid &&
    now < entry.deliverBy);

const readClaimed = Effect.fn("Outbox.readClaimed")(function* readClaimed(
  file: string
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(file).pipe(Effect.result);

  if (Result.isFailure(raw)) {
    return missing(raw.failure)
      ? Result.fail(Option.none<string>())
      : Result.fail(Option.some(reasonOf(raw.failure)));
  }

  return yield* Schema.decodeEffect(EntryJson)(raw.success).pipe(
    Effect.match({
      onFailure: (failure) => Result.fail(Option.some(reasonOf(failure))),
      onSuccess: (entry) => Result.succeed(entry),
    })
  );
});

const quarantine = Effect.fn("Outbox.quarantine")(function* quarantine(
  paths: OutboxPaths,
  base: string,
  current: string,
  now: number,
  reason: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const kept = path.join(paths.failed, `${path.basename(base)}.unreadable`);

  const record: FailedEntryValue = {
    code: "NotAttempted",
    failedAt: now,
    from: "",
    messageId: path.basename(base),
    queuedAt: now,
    reason: `Outbox entry is unreadable; kept for review at ${kept}: ${reason}`,
    recipientDid: "",
    to: "",
  };

  yield* fs.makeDirectory(paths.failed, { recursive: true });
  yield* fs.rename(current, kept);
  yield* writePrivateJson(
    path.join(paths.failed, path.basename(base)),
    yield* Schema.encodeEffect(FailedJson)(record)
  );
  yield* Effect.logError("Rat King outbox entry is unreadable; moved aside", {
    kept,
    reason,
  });

  return record;
});

export const flush = Effect.fn("Outbox.flush")(function* flush(
  paths: OutboxPaths,
  senderDid: string,
  claimant: ProcessProbeValue,
  submit: (entry: OutboxEntryValue) => Effect.Effect<SendOutcome>
) {
  const fs = yield* FileSystem.FileSystem;

  yield* reclaimStale(paths, claimant);

  const listed = yield* list(paths);
  const delivered: OutboxEntryValue[] = [];
  const failed: FailedEntryValue[] = [];
  let remaining = 0;
  let stalled = Option.none<string>();

  for (const { entry: peek, file } of listed) {
    const now = yield* Clock.currentTimeMillis;

    if (yield* settledMarker(paths, file)) {
      continue;
    }

    if (
      Result.isSuccess(peek) &&
      waits(peek.success, senderDid, now, stalled)
    ) {
      remaining += 1;

      continue;
    }

    const taken = yield* claim(file, claimant);

    if (Option.isNone(taken)) {
      continue;
    }

    const read = yield* readClaimed(taken.value);

    if (Result.isFailure(read)) {
      if (Option.isSome(read.failure)) {
        failed.push(
          yield* quarantine(paths, file, taken.value, now, read.failure.value)
        );
      }

      continue;
    }

    const entry = read.success;

    if (waits(entry, senderDid, now, stalled)) {
      yield* fs.rename(taken.value, file).pipe(Effect.ignore);
      remaining += 1;

      continue;
    }

    const record = (
      code: FailedEntryValue["code"],
      reason: string
    ): FailedEntryValue => ({
      code,
      failedAt: now,
      from: entry.from,
      messageId: entry.messageId,
      queuedAt: entry.queuedAt,
      reason,
      recipientDid: entry.envelope.aad.recipientDid,
      to: entry.to,
    });

    if (entry.pendingReceipt !== undefined) {
      if (
        yield* Ledger.recordReceipt(
          paths.state,
          entry.pendingReceipt,
          entry.queuedAt
        )
      ) {
        yield* retire(paths, file, taken.value);
      } else {
        yield* fs.rename(taken.value, file);
        remaining += 1;
      }

      continue;
    }

    const terminal = terminalOf(entry, senderDid, now, record);

    if (Option.isSome(terminal)) {
      failed.push(yield* failEntry(paths, file, taken.value, terminal.value));

      continue;
    }

    const outcome = yield* submit(entry);

    if (SendOutcomes.$is("Accepted")(outcome)) {
      const row = Ledger.admission(
        {
          from: entry.from,
          senderSession: entry.senderSession ?? "unknown",
          to: entry.to,
        },
        outcome.receipt,
        yield* Clock.currentTimeMillis
      );

      if (yield* Ledger.recordReceipt(paths.state, row, entry.queuedAt)) {
        yield* retire(paths, file, taken.value);
      } else {
        yield* deferReceipt(taken.value, entry, row).pipe(Effect.ignore);
        yield* fs.rename(taken.value, file);
        remaining += 1;
      }

      delivered.push(entry);
    } else if (SendOutcomes.$is("Uncertain")(outcome)) {
      yield* fs.rename(taken.value, file).pipe(Effect.ignore);
      stalled = Option.some(outcome.error.reason);
      remaining += 1;
    } else {
      failed.push(
        yield* failEntry(
          paths,
          file,
          taken.value,
          SendOutcomes.$is("Rejected")(outcome)
            ? record(
                "Rejected",
                `${outcome.error.error ?? "Rejected"} (${outcome.error.status ?? "4xx"}): ${outcome.error.reason}`
              )
            : record("NotAttempted", outcome.reason)
        )
      );
    }
  }

  return { delivered, failed, remaining, stalled } satisfies FlushReport;
});
