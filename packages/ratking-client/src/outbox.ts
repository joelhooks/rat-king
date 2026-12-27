import { plaintext } from "@rat-king/envelope/canonical";
import { plaintextBody } from "@rat-king/envelope/signed";
import * as Defs from "@rat-king/lexicon/defs";
import { SendOutcomes } from "@rat-king/mailbox-client";
import type { SendOutcome } from "@rat-king/mailbox-client";
import { PayloadJson } from "@rat-king/mailbox-client/payload";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Metric,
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
import { AgentName, provisionLabel } from "./name.ts";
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
  encrypted: Schema.optionalKey(Schema.Literal(true)),
  failedAt: Schema.Int,
  from: Schema.String,
  messageId: Schema.String,
  queuedAt: Schema.Int,
  reason: Schema.String,
  recipientDid: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  to: Schema.String,
  woke: Schema.optionalKey(Schema.Boolean),
});

export type FailedEntryValue = typeof FailedEntry.Type;

type Failure = Pick<FailedEntryValue, "code" | "failedAt" | "reason">;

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

const ACCEPTED = ".json.accepted.";

const Stamp = Schema.fromJsonString(
  Schema.Tuple([
    Schema.Int,
    Schema.Int,
    Schema.NullOr(Schema.Int),
    Schema.NullOr(Schema.Int),
  ])
);

const stampedName = (base: string, row: Ledger.ReceiptRow) => {
  const stamp = JSON.stringify([
    row.seq,
    row.acceptedAt,
    row.recipientGeneration === "unknown" ? null : row.recipientGeneration,
    row.ackedAt === "unknown" ? null : row.ackedAt,
  ]);

  return `${base}.accepted.${stamp}.json`;
};

const decodeEntry = (name: string, raw: string) =>
  Effect.gen(function* restoreStamp() {
    const entry = yield* Schema.decodeEffect(EntryJson)(raw);
    const start = name.indexOf(ACCEPTED);

    if (start === -1) {
      return entry;
    }

    const stamp = name.slice(start + ACCEPTED.length).split(".json")[0] ?? "";

    const [seq, acceptedAt, generation, ack] =
      yield* Schema.decodeEffect(Stamp)(stamp);

    return {
      ...entry,
      heldUntil: 0,
      pendingReceipt: {
        acceptedAt,
        ackedAt: ack ?? "unknown",
        from: entry.from,
        id: entry.messageId,
        recipientGeneration: generation ?? "unknown",
        senderSession: entry.senderSession ?? "unknown",
        seq,
        to: entry.to,
      },
    } satisfies OutboxEntryValue;
  });

export const repairAlarms = Metric.counter(
  "ratking_receipt_repair_alarms_total",
  { incremental: true }
);

const alarmed = new Set<string>();

const alarm = (entry: OutboxEntryValue, reason: string) =>
  Effect.gen(function* raiseAlarm() {
    if (alarmed.has(entry.messageId)) {
      return;
    }

    alarmed.add(entry.messageId);
    yield* Metric.update(repairAlarms, 1);
    yield* Effect.logError("Rat King accepted mail needs receipt repair", {
      from: entry.from,
      id: entry.messageId,
      reason,
      to: entry.to,
    });
  });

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

const release = (current: string, base: string) =>
  FileSystem.FileSystem.use((fs) => fs.rename(current, base)).pipe(
    Effect.catchTag("PlatformError", (failure) =>
      missing(failure)
        ? Effect.void
        : Effect.logWarning("Rat King outbox claim awaits stale recovery", {
            reason: failure.reason._tag,
          })
    )
  );

export const deferReceipt = Effect.fn("Outbox.deferReceipt")(
  function* deferReceipt(
    file: string,
    entry: OutboxEntryValue,
    pendingReceipt: Ledger.ReceiptRow,
    base: string = file
  ) {
    const fs = yield* FileSystem.FileSystem;

    const saved = yield* park(
      file,
      { ...entry, pendingReceipt },
      "Accepted; local receipt pending"
    ).pipe(Effect.result);

    if (Result.isFailure(saved)) {
      const stamped = yield* fs
        .rename(file, stampedName(base, pendingReceipt))
        .pipe(Effect.result);

      if (Result.isSuccess(stamped)) {
        return;
      }

      yield* alarm(
        entry,
        "Could not persist acceptance; check storage before replay"
      );
    }

    if (file !== base) {
      yield* release(file, base);
    }
  }
);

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

const letterOf = (envelope: Defs.EncryptedEnvelopeValue) =>
  plaintext(envelope)
    ? plaintextBody(envelope).pipe(
        Effect.flatMap(Schema.decodeEffect(PayloadJson)),
        Effect.map(({ summary }) => (summary === undefined ? {} : { summary })),
        Effect.orElseSucceed(() => ({}))
      )
    : Effect.succeed({ encrypted: true as const });

const failEntry = Effect.fn("Outbox.fail")(function* failEntry(
  paths: OutboxPaths,
  base: string,
  current: string,
  entry: OutboxEntryValue,
  failure: Failure
) {
  const path = yield* Path.Path;

  const record: FailedEntryValue = {
    ...failure,
    ...(yield* letterOf(entry.envelope)),
    from: entry.from,
    messageId: entry.messageId,
    queuedAt: entry.queuedAt,
    recipientDid: entry.envelope.aad.recipientDid,
    to: entry.to,
    woke: entry.intent.woke,
  };

  yield* writePrivateJson(
    path.join(paths.failed, path.basename(base)),
    yield* Schema.encodeEffect(FailedJson)(record)
  );
  yield* retire(paths, base, current);
  yield* trimFailed(paths.failed).pipe(
    Effect.tapError(() =>
      Effect.logWarning("Rat King could not trim outbox failure history")
    ),
    Effect.ignore
  );

  return record;
});

export interface Listed {
  readonly file: string;
  readonly entry: Result.Result<OutboxEntryValue, string>;
}

const readAll = (
  directory: string,
  listed: readonly string[],
  concurrency = 1
) =>
  Effect.gen(function* readEntries() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const read = (name: string): Effect.Effect<Listed> => {
      const file = path.join(directory, name);

      return fs.readFileString(file).pipe(
        Effect.flatMap((raw) => decodeEntry(name, raw)),
        Effect.match({
          onFailure: (failure) => ({
            entry: Result.fail(reasonOf(failure)),
            file,
          }),
          onSuccess: (entry) => ({ entry: Result.succeed(entry), file }),
        })
      );
    };

    return yield* Effect.forEach(listed, read, { concurrency });
  });

export const list = Effect.fn("Outbox.list")(function* list(
  paths: OutboxPaths
) {
  return yield* readAll(paths.queue, yield* names(paths.queue));
});

export const Delivery = Schema.Union([
  Schema.Struct({ id: Schema.String, state: Schema.Literal("unknown") }),
  Schema.Struct({ id: Schema.String, state: Schema.Literal("delivered") }),
  Schema.Struct({
    deliverBy: Schema.String,
    id: Schema.String,
    state: Schema.Literal("queued"),
  }),
  Schema.Struct({
    code: FailureCode,
    id: Schema.String,
    reason: Schema.String,
    state: Schema.Literal("failed"),
  }),
]);

export class DeliveryError extends Schema.TaggedError<DeliveryError>()(
  "DeliveryError",
  {
    reason: Schema.String,
  }
) {}

const unreadable = (store: string) => () =>
  new DeliveryError({
    reason: `Cannot read local ${store}: inaccessible or corrupt delivery evidence`,
  });

const matchingFiles = Effect.fn("Outbox.matchingFiles")(function* matchingFiles(
  directory: string,
  id: string
) {
  const fs = yield* FileSystem.FileSystem;

  const files = yield* fs
    .readDirectory(directory)
    .pipe(Effect.catchIf(missing, () => Effect.succeed([])));

  return files.filter((file) => {
    const name = claimOf(file)?.base ?? file;

    return (
      visible(name) &&
      (name.endsWith(`-${id}.json`) || name.includes(`-${id}${ACCEPTED}`))
    );
  });
});

const queuedDelivery = Effect.fn("Outbox.queuedDelivery")(
  function* queuedDelivery(paths: OutboxPaths, from: string, id: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let pending = false;
    let deliverBy: string | undefined;

    const matches = yield* matchingFiles(paths.queue, id);

    const files =
      matches.length === 0 ? yield* matchingFiles(paths.queue, id) : matches;

    for (const name of files) {
      const raw = yield* fs.readFileString(path.join(paths.queue, name));
      const entry = yield* decodeEntry(name, raw);

      if (
        entry.messageId !== id ||
        entry.from !== from ||
        entry.envelope.aad.messageId !== id ||
        (entry.pendingReceipt !== undefined && entry.pendingReceipt.id !== id)
      ) {
        return yield* unreadable("queue")();
      }

      const deadline = DateTime.make(entry.deliverBy);

      if (Option.isNone(deadline)) {
        return yield* unreadable("queue")();
      }

      deliverBy = DateTime.formatIso(deadline.value);
      pending ||= entry.pendingReceipt !== undefined;
    }

    return { deliverBy, pending };
  }
);

const failedDelivery = Effect.fn("Outbox.failedDelivery")(
  function* failedDelivery(paths: OutboxPaths, from: string, id: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let failure: FailedEntryValue | undefined;

    for (const name of yield* matchingFiles(paths.failed, id)) {
      const raw = yield* fs.readFileString(path.join(paths.failed, name));
      failure = yield* Schema.decodeEffect(FailedJson)(raw);

      if (failure.messageId !== id || failure.from !== from) {
        return yield* unreadable("failed records")();
      }
    }

    return failure;
  }
);

export const delivery = Effect.fn("Outbox.delivery")(function* delivery(
  state: string,
  from: string,
  id: string
) {
  if (!Schema.is(AgentName)(from) || !/^[a-z2-7]{13}$/u.test(id)) {
    return yield* new DeliveryError({
      reason: "Expected a sender name and a message ID",
    });
  }

  const paths = outboxPaths(yield* Path.Path, state, provisionLabel(from));

  const queue = yield* queuedDelivery(paths, from, id).pipe(
    Effect.retry({
      times: 2,
      while: (error) =>
        Predicate.isTagged(error, "PlatformError") && missing(error),
    }),
    Effect.mapError(unreadable("queue"))
  );

  const failure = yield* failedDelivery(paths, from, id).pipe(
    Effect.mapError(unreadable("failed records"))
  );

  const accepted = yield* Ledger.hasReceipt(state, from, id).pipe(
    Effect.mapError(unreadable("receipt ledger"))
  );

  if (accepted || queue.pending) {
    return { id, state: "delivered" } satisfies typeof Delivery.Type;
  }

  if (failure !== undefined) {
    return {
      code: failure.code,
      id,
      reason: failure.reason,
      state: "failed",
    } satisfies typeof Delivery.Type;
  }

  if (queue.deliverBy !== undefined) {
    return {
      deliverBy: queue.deliverBy,
      id,
      state: "queued",
    } satisfies typeof Delivery.Type;
  }

  return { id, state: "unknown" } satisfies typeof Delivery.Type;
});

const workFile = (name: string) => visible(name) || claimOf(name) !== undefined;

export const hasWork = (paths: OutboxPaths) =>
  entries(paths.queue).pipe(Effect.map((files) => files.some(workFile)));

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
  readonly receiptRepairs: number;
}

const queueContents = Effect.fn("Outbox.queueContents")(function* queueContents(
  paths: OutboxPaths
) {
  const files = (yield* entries(paths.queue)).filter(workFile);

  const all = yield* readAll(paths.queue, files, 8);

  const queued = all.filter(
    ({ entry }) =>
      Result.isFailure(entry) || entry.success.pendingReceipt === undefined
  );

  return { queued, receiptRepairs: all.length - queued.length };
});

export const count = (paths: OutboxPaths) =>
  queueContents(paths).pipe(Effect.map(({ queued }) => queued.length));

export const summarize = Effect.fn("Outbox.summarize")(function* summarize(
  paths: OutboxPaths
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { queued, receiptRepairs } = yield* queueContents(paths);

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
    receiptRepairs,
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

const leaseReason =
  "LeaseMismatch: the sender's reader lease did not match during replay";

const expiryStall = (
  prior: Option.Option<string>,
  entry: OutboxEntryValue,
  senderDid: string
) =>
  entry.senderDid === senderDid && entry.reason === leaseReason
    ? Option.orElseSome(prior, () => leaseReason)
    : prior;

const terminalOf = (
  entry: OutboxEntryValue,
  senderDid: string,
  now: number,
  blockedBy: Option.Option<string>,
  record: (code: FailedEntryValue["code"], reason: string) => Failure
) => {
  if (entry.senderDid !== senderDid) {
    return Option.some(
      record(
        "NotAttempted",
        "The sender's identity changed since this message was queued; replay stopped"
      )
    );
  }

  return now >= entry.deliverBy
    ? Option.some(
        record(
          "Uncertain",
          `Admission not confirmed within ${minutes(entry.deliverBy - entry.queuedAt)} minutes in the outbox: ${Option.getOrElse(blockedBy, () => entry.reason)}`
        )
      )
    : Option.none<Failure>();
};

export const reclaimStale = Effect.fn("Outbox.reclaimStale")(
  function* reclaimStale(paths: OutboxPaths, claimant: ProcessProbeValue) {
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

      yield* release(
        path.join(paths.queue, name),
        path.join(paths.queue, owner.base)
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
  const path = yield* Path.Path;
  const raw = yield* fs.readFileString(file).pipe(Effect.result);

  if (Result.isFailure(raw)) {
    return missing(raw.failure)
      ? Result.fail(Option.none<string>())
      : Result.fail(Option.some(reasonOf(raw.failure)));
  }

  return yield* decodeEntry(path.basename(file), raw.success).pipe(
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

  const metadata = path.join(paths.failed, path.basename(base));
  yield* writePrivateJson(
    metadata,
    yield* Schema.encodeEffect(FailedJson)(record)
  );
  yield* fs
    .rename(current, kept)
    .pipe(Effect.tapError(() => removeQuietly(metadata).pipe(Effect.ignore)));
  yield* Effect.logError("Rat King outbox entry is unreadable; moved aside", {
    kept,
    reason,
  });

  return record;
});

const repairClaim = Effect.fn("Outbox.repairClaim")(function* repairClaim(
  paths: OutboxPaths,
  base: string,
  current: string,
  entry: OutboxEntryValue
) {
  if (entry.pendingReceipt !== undefined) {
    if (
      yield* Ledger.recordReceipt(
        paths.state,
        entry.pendingReceipt,
        entry.queuedAt
      )
    ) {
      yield* retire(paths, base, current);

      return true;
    }

    if ((yield* Clock.currentTimeMillis) - entry.queuedAt >= 5 * 60_000) {
      yield* alarm(
        entry,
        "Receipt still missing five minutes after enqueue; check storage and row size"
      );
    }
  }

  yield* release(current, base);

  return false;
});

export const repairReceipts = Effect.fn("Outbox.repairReceipts")(
  function* repairReceipts(paths: OutboxPaths, claimant: ProcessProbeValue) {
    yield* reclaimStale(paths, claimant);

    for (const { entry, file } of yield* list(paths)) {
      if (
        Result.isFailure(entry) ||
        entry.success.pendingReceipt === undefined
      ) {
        continue;
      }

      const taken = yield* claim(file, claimant);

      if (Option.isNone(taken)) {
        continue;
      }

      const read = yield* readClaimed(taken.value);

      if (Result.isFailure(read)) {
        yield* release(taken.value, file);
        continue;
      }

      yield* repairClaim(paths, file, taken.value, read.success);
    }
  }
);

const leaseMismatch = (outcome: SendOutcome): boolean =>
  SendOutcomes.$is("Rejected")(outcome) &&
  outcome.error.error === "LeaseMismatch";

const stallReason = Effect.fn("Outbox.stallReason")(function* stallReason(
  current: string,
  entry: OutboxEntryValue,
  outcome: SendOutcome
) {
  const reason = SendOutcomes.$is("Uncertain")(outcome)
    ? outcome.error.reason
    : leaseReason;

  if (
    entry.reason !== reason &&
    (entry.reason === leaseReason || reason === leaseReason)
  ) {
    yield* park(current, entry, reason).pipe(
      Effect.catch(() =>
        Effect.logWarning("Rat King could not save the outbox stall reason")
      )
    );
  }

  return reason;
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
  let blockedBy = Option.none<string>();

  const persistFailure = <E, R>(
    base: string,
    current: string,
    save: Effect.Effect<FailedEntryValue, E, R>
  ) =>
    Effect.gen(function* saveFailure() {
      const saved = yield* save.pipe(Effect.result);

      if (Result.isSuccess(saved)) {
        failed.push(saved.success);

        return;
      }

      yield* Effect.logWarning(
        "Rat King could not save an outbox failure; keeping the entry for retry"
      );
      yield* release(current, base);
      remaining += 1;
    });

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
        yield* persistFailure(
          file,
          taken.value,
          quarantine(paths, file, taken.value, now, read.failure.value)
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
    ): Failure => ({ code, failedAt: now, reason });

    if (entry.pendingReceipt !== undefined) {
      if (!(yield* repairClaim(paths, file, taken.value, entry))) {
        remaining += 1;
      }

      continue;
    }

    const terminal = terminalOf(entry, senderDid, now, blockedBy, record);

    if (Option.isSome(terminal)) {
      blockedBy = expiryStall(blockedBy, entry, senderDid);
      yield* persistFailure(
        file,
        taken.value,
        failEntry(paths, file, taken.value, entry, terminal.value)
      );

      continue;
    }

    const outcome = yield* submit(entry);
    blockedBy = Option.none();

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
        yield* deferReceipt(taken.value, entry, row, file);
        remaining += 1;
      }

      delivered.push(entry);
    } else if (
      SendOutcomes.$is("Uncertain")(outcome) ||
      leaseMismatch(outcome)
    ) {
      const reason = yield* stallReason(taken.value, entry, outcome);

      yield* release(taken.value, file);
      stalled = Option.some(reason);
      blockedBy = stalled;
      remaining += 1;
    } else {
      yield* persistFailure(
        file,
        taken.value,
        failEntry(
          paths,
          file,
          taken.value,
          entry,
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
