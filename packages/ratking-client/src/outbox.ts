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
  Result,
  Schema,
} from "effect";

import { writePrivateJson } from "./directory.ts";
import { reasonOf } from "./errors.ts";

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
  queuedAt: Schema.Int,
  reason: Schema.String,
  senderDid: Schema.String,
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
  readonly queue: string;
  readonly failed: string;
}

export const outboxPaths = (path: Path.Path, state: string, label: string) => ({
  failed: path.join(state, "outbox-failed", label),
  queue: path.join(state, "outbox", label),
});

const pad = (value: number, width: number) =>
  String(Math.max(0, Math.trunc(value))).padStart(width, "0");

export const entryName = (entry: OutboxEntryValue, index: number) =>
  `${pad(entry.queuedAt, 15)}-${pad(index, 3)}-${entry.messageId}.json`;

const visible = (name: string) =>
  name.endsWith(".json") && !name.startsWith(".");

const names = (directory: string) =>
  Effect.gen(function* listNames() {
    const fs = yield* FileSystem.FileSystem;

    if (!(yield* fs.exists(directory))) {
      return [];
    }

    return (yield* fs.readDirectory(directory)).filter(visible).toSorted();
  });

const removeQuietly = (file: string) =>
  FileSystem.FileSystem.use((fs) => fs.remove(file)).pipe(
    Effect.catchTag("PlatformError", (failure) =>
      Predicate.isTagged(failure.reason, "NotFound")
        ? Effect.void
        : Effect.fail(failure)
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

export const settle = removeQuietly;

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
  file: string,
  record: FailedEntryValue
) {
  const path = yield* Path.Path;

  yield* writePrivateJson(
    path.join(paths.failed, path.basename(file)),
    yield* Schema.encodeEffect(FailedJson)(record)
  );
  yield* removeQuietly(file);
  yield* trimFailed(paths.failed);

  return record;
});

export interface Listed {
  readonly file: string;
  readonly entry: Result.Result<OutboxEntryValue, string>;
}

export const list = Effect.fn("Outbox.list")(function* list(
  paths: OutboxPaths
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const read = (name: string): Effect.Effect<Listed> => {
    const file = path.join(paths.queue, name);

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

  return yield* Effect.all((yield* names(paths.queue)).map(read));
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
  const queued = yield* list(paths);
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

export const flush = Effect.fn("Outbox.flush")(function* flush(
  paths: OutboxPaths,
  senderDid: string,
  submit: (entry: OutboxEntryValue) => Effect.Effect<SendOutcome>
) {
  const listed = yield* list(paths);
  const delivered: OutboxEntryValue[] = [];
  const failed: FailedEntryValue[] = [];
  let remaining = 0;
  let stalled = Option.none<string>();

  for (const { entry: read, file } of listed) {
    const now = yield* Clock.currentTimeMillis;

    if (Result.isFailure(read)) {
      failed.push(
        yield* failEntry(paths, file, {
          code: "NotAttempted",
          failedAt: now,
          from: "",
          messageId: file,
          queuedAt: now,
          reason: `Outbox entry is unreadable: ${read.failure}`,
          recipientDid: "",
          to: "",
        })
      );

      continue;
    }

    const entry = read.success;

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

    if (entry.heldUntil > now) {
      remaining += 1;

      continue;
    }

    if (entry.senderDid !== senderDid) {
      failed.push(
        yield* failEntry(
          paths,
          file,
          record(
            "NotAttempted",
            "The sender's identity changed since this message was queued; nothing was sent"
          )
        )
      );

      continue;
    }

    if (now >= entry.deliverBy) {
      failed.push(
        yield* failEntry(
          paths,
          file,
          record(
            "Uncertain",
            `Admission not confirmed within ${minutes(entry.deliverBy - entry.queuedAt)} minutes in the outbox: ${entry.reason}`
          )
        )
      );

      continue;
    }

    if (Option.isSome(stalled)) {
      remaining += 1;

      continue;
    }

    const outcome = yield* submit(entry);

    if (SendOutcomes.$is("Accepted")(outcome)) {
      yield* settle(file);
      delivered.push(entry);
    } else if (SendOutcomes.$is("Uncertain")(outcome)) {
      stalled = Option.some(outcome.error.reason);
      remaining += 1;
    } else {
      failed.push(
        yield* failEntry(
          paths,
          file,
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
