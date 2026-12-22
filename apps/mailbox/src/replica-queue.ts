import { Cause, Clock, Effect, Schema } from "effect";
import { constant } from "effect/Function";

import {
  cellKey,
  fauxCell,
  maxBytes,
  partKey,
  passCuts,
  pendingKey,
  Snapshot,
} from "./replica.ts";

export interface ObjectReader {
  readonly get: (
    key: string
  ) => Promise<{ size: number; text: () => Promise<string> } | null>;
}

interface Item {
  readonly key: string;
  readonly uploaded: Pick<Date, "getTime">;
}

export interface Queue extends ObjectReader {
  readonly list: (options: {
    prefix: string;
    limit: number;
    cursor?: string;
  }) => Promise<{
    objects: readonly Item[];
    truncated: boolean;
    cursor?: string;
  }>;
  readonly delete: (key: string) => Promise<void>;
  readonly put: (
    key: string,
    value: string | ReadableStream<Uint8Array>,
    options?: { onlyIf: { etagMatches: string } | { etagDoesNotMatch: string } }
  ) => Promise<{ key: string } | null>;
  readonly get: (key: string) => Promise<{
    size: number;
    text: () => Promise<string>;
    body: ReadableStream<Uint8Array> | null;
    etag: string;
  } | null>;
}

const Envelope = Schema.fromJsonString(
  Schema.Struct({
    body: Schema.String,
    digest: Schema.String,
    sampled: Schema.Int.check(Schema.isGreaterThan(0)),
  })
);

const sha256 = Effect.fn("Replica.sha256")(function* sha256(text: string) {
  const hash = yield* Effect.promise(
    crypto.subtle.digest.bind(
      crypto.subtle,
      "SHA-256",
      new TextEncoder().encode(text)
    )
  );

  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
});

export const readCut = Effect.fn("Replica.readCut")(function* readCut(
  bucket: ObjectReader,
  key: string
) {
  const item = yield* Effect.promise(constant(bucket.get(key)));

  if (item === null) {
    return null;
  }

  if (item.size > maxBytes * 2 + 256) {
    throw new Error("Oversize cut");
  }

  const text = yield* Effect.promise(item.text.bind(item));

  const envelope = key.startsWith("cold/")
    ? undefined
    : yield* Schema.decodeEffect(Envelope)(text);

  const body = envelope?.body ?? text;

  if (new TextEncoder().encode(body).length > maxBytes) {
    throw new Error("Oversize cut");
  }

  const digest = yield* sha256(body);

  const snapshot = yield* Schema.decodeEffect(Schema.fromJsonString(Snapshot))(
    body
  );

  if (!fauxCell(snapshot)) {
    throw new Error("Wrong replica cell");
  }

  if (
    envelope !== undefined &&
    (digest !== envelope.digest || key !== pendingKey(snapshot))
  ) {
    throw new Error("Corrupt queue");
  }

  return { body, digest, sampled: envelope?.sampled, snapshot };
});

const readParts = Effect.fn("Replica.readParts")(function* readParts(
  bucket: ObjectReader,
  cut: typeof Snapshot.Type
) {
  const parts: string[] = [];

  for (const digest of cut.parts ?? []) {
    const item = yield* Effect.promise(
      constant(bucket.get(partKey(cut, digest)))
    );

    if (item === null) {
      continue;
    }

    if (item.size > maxBytes) {
      throw new Error("Oversize cut");
    }

    const text = yield* Effect.promise(item.text.bind(item));

    if ((yield* sha256(text)) !== digest) {
      throw new Error("Corrupt part");
    }

    parts.push(text);
  }

  return parts;
});

const order = (items: readonly Item[]) => {
  const cells = new Map<string, Item[]>();

  for (const item of items) {
    const cell = item.key.split("/")[1] ?? "unknown";
    const group = cells.get(cell) ?? [];
    group.push(item);
    cells.set(cell, group);
  }

  const ordered = [...cells.values()].flatMap((group) => {
    const chain = group.toSorted((a, b) => a.key.localeCompare(b.key));
    const seed = chain.findLast((item) => item.key.endsWith("/seed"));

    return [
      ...(seed === undefined ? [] : [seed]),
      ...chain.filter((item) => item !== seed),
    ].map((item, index) => ({ index, item }));
  });

  return ordered.toSorted(
    (a, b) =>
      a.index - b.index || a.item.uploaded.getTime() - b.item.uploaded.getTime()
  );
};

const confirm = Effect.fn("Replica.confirm")(function* confirm(
  bucket: Queue,
  cut: typeof Snapshot.Type
) {
  const key = `applied/${yield* sha256(cellKey(cut))}`;
  const prior = yield* Effect.promise(constant(bucket.get(key)));

  if (prior !== null) {
    const previous = yield* Schema.decodeEffect(Snapshot.fields.watermark)(
      yield* Effect.promise(prior.text.bind(prior))
    );

    if (previous >= cut.watermark) {
      return yield* Effect.void;
    }
  }

  const onlyIf =
    prior === null ? { etagDoesNotMatch: "*" } : { etagMatches: prior.etag };

  const saved = yield* Effect.promise(
    constant(bucket.put(key, cut.watermark, { onlyIf }))
  );

  if (saved === null) {
    return yield* Effect.fail("Head raced");
  }

  return yield* Effect.void;
});

const reasons = [
  "Stale or conflicting replica head",
  "Snapshot schema mismatch",
  "Divergent replica",
  "Rehearsal requires a fresh seed",
  "Wrong replica cell",
  "Wrong mailbox recipient",
  "Corrupt queue",
  "Corrupt part",
  "Oversize cut",
];

export const knownReason = (cause: Cause.Cause<unknown>) => {
  const failure = Cause.squash(cause);

  return failure instanceof Error
    ? reasons.find((message) => failure.message === message)
    : undefined;
};

export const drain = Effect.fn("Replica.drain")(function* drain(
  bucket: Queue,
  apply: (
    cut: typeof Snapshot.Type,
    body: string,
    digest: string,
    parts: readonly string[]
  ) => Effect.Effect<boolean>
) {
  const items: Item[] = [];
  let cursor: string | undefined;

  do {
    const page = yield* Effect.promise(
      constant(
        bucket.list(
          cursor === undefined
            ? { limit: 1000, prefix: "pending/" }
            : { cursor, limit: 1000, prefix: "pending/" }
        )
      )
    );

    items.push(...page.objects);

    if (
      page.truncated &&
      (page.cursor === undefined ||
        page.cursor === "" ||
        page.cursor === cursor)
    ) {
      throw new Error("Missing page cursor");
    }

    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);

  let oldest = yield* Clock.currentTimeMillis;

  for (const item of items) {
    oldest = Math.min(oldest, item.uploaded.getTime());
  }

  let applied = 0;
  let failed = 0;
  let retained = 0;
  const selected = order(items).slice(0, passCuts);
  const blocked = new Set<string>();
  let examined = 0;

  const visit = Effect.fn("Replica.visit")(function* visit(key: string) {
    const cell = key.split("/")[1] ?? "unknown";

    if (blocked.has(cell)) {
      retained += 1;

      return yield* Effect.void;
    }

    examined += 1;
    let phase = "Read failed";

    const process = Effect.gen(function* processCut() {
      const cut = yield* readCut(bucket, key);

      if (cut === null) {
        return yield* Effect.void;
      }

      const { body, digest, sampled, snapshot } = cut;
      oldest = Math.min(oldest, sampled ?? oldest);
      const parts = yield* readParts(bucket, snapshot);
      phase = "Restore failed";

      if (yield* apply(snapshot, body, digest, parts)) {
        applied += 1;
      }

      phase = "Head update failed";
      yield* confirm(bucket, snapshot);
      phase = "Delete failed";
      yield* Effect.promise(constant(bucket.delete(key)));

      for (const part of snapshot.parts ?? []) {
        yield* Effect.promise(constant(bucket.delete(partKey(snapshot, part))));
      }

      return yield* Effect.void;
    });

    return yield* process.pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* quarantine() {
          failed += 1;

          blocked.add(cell);
          const failure = Cause.squash(cause);

          const deterministic =
            phase === "Read failed" && Schema.isSchemaError(failure)
              ? "Invalid cut"
              : knownReason(cause);

          const reason = deterministic ?? phase;
          yield* Effect.logError("REPLICA_SYNC_FAILED", { cell, key, reason });

          if (
            deterministic === undefined ||
            (phase !== "Read failed" && phase !== "Restore failed")
          ) {
            retained += 1;

            return yield* Effect.void;
          }

          const original = yield* Effect.promise(constant(bucket.get(key)));

          if (original === null) {
            return yield* Effect.void;
          }

          const saved = yield* Effect.promise(
            constant(bucket.put(`poison/${key.slice(8)}`, original.body ?? ""))
          );

          if (saved === null) {
            return yield* Effect.fail("Quarantine refused");
          }

          return yield* Effect.promise(constant(bucket.delete(key)));
        }).pipe(
          Effect.catchCause(() => {
            retained += 1;

            return Effect.logError("REPLICA_SYNC_FAILED", {
              key,
              reason: "Quarantine failed",
            });
          })
        )
      )
    );
  });

  for (const { item } of selected) {
    yield* visit(item.key);
  }

  return {
    applied,
    backlog: items.length > selected.length || retained > 0,
    examined,
    failed,
    lagMs: (yield* Clock.currentTimeMillis) - oldest,
    queued: items.length,
  };
});
