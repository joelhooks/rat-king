import { Cause, Clock, Effect, Schema } from "effect";
import { constant } from "effect/Function";

import { fauxCell, maxBytes, pendingKey, Snapshot } from "./replica.ts";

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
    value: string | ReadableStream<Uint8Array>
  ) => Promise<{ key: string } | null>;
  readonly get: (key: string) => Promise<{
    size: number;
    text: () => Promise<string>;
    body: ReadableStream<Uint8Array> | null;
  } | null>;
}

const Envelope = Schema.fromJsonString(
  Schema.Struct({
    body: Schema.String,
    digest: Schema.String,
    sampled: Schema.Int.check(Schema.isGreaterThan(0)),
  })
);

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
  const bytes = new TextEncoder().encode(body);

  if (bytes.length > maxBytes) {
    throw new Error("Oversize cut");
  }

  const hash = yield* Effect.promise(
    crypto.subtle.digest.bind(crypto.subtle, "SHA-256", bytes)
  );

  const digest = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");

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

const order = (items: readonly Item[]) => {
  const cells = new Map<string, Item[]>();

  for (const item of items) {
    const cell = item.key.split("/")[1] ?? "unknown";
    const group = cells.get(cell) ?? [];
    group.push(item);
    cells.set(cell, group);
  }

  const ordered = [...cells.values()].flatMap((group) =>
    group
      .toSorted((a, b) => a.key.localeCompare(b.key))
      .map((item, index) => ({ index, item }))
  );

  return ordered.toSorted(
    (a, b) =>
      a.index - b.index || a.item.uploaded.getTime() - b.item.uploaded.getTime()
  );
};

const reasons = [
  "Missing replica predecessor",
  "Stale or conflicting replica head",
  "Snapshot schema mismatch",
  "Divergent replica",
  "Wrong replica cell",
  "Wrong mailbox recipient",
  "Corrupt queue",
  "Oversize cut",
];

export const drain = Effect.fn("Replica.drain")(function* drain(
  bucket: Queue,
  apply: (
    cut: typeof Snapshot.Type,
    body: string,
    digest: string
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
  const selected = order(items).slice(0, 300);

  const visit = Effect.fn("Replica.visit")(function* visit(key: string) {
    let phase = "Invalid cut";

    const process = Effect.gen(function* processCut() {
      const cut = yield* readCut(bucket, key);

      if (cut === null) {
        return yield* Effect.void;
      }

      oldest = Math.min(oldest, cut.sampled ?? oldest);
      phase = "Restore failed";

      if (yield* apply(cut.snapshot, cut.body, cut.digest)) {
        applied += 1;
      }

      phase = "Delete failed";

      return yield* Effect.promise(constant(bucket.delete(key)));
    });

    yield* process.pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* quarantine() {
          failed += 1;

          const reason =
            reasons.find((message) => Cause.pretty(cause).includes(message)) ??
            phase;

          const cell = key.split("/")[1] ?? "unknown";
          yield* Effect.logError("REPLICA_SYNC_FAILED", { cell, key, reason });

          if (phase === "Delete failed") {
            retained += 1;

            return yield* Effect.void;
          }

          const original = yield* Effect.promise(constant(bucket.get(key)));

          if (original === null) {
            return yield* Effect.void;
          }

          yield* Effect.promise(
            constant(bucket.put(`poison/${key.slice(8)}`, original.body ?? ""))
          );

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
    examined: selected.length,
    failed,
    lagMs: (yield* Clock.currentTimeMillis) - oldest,
    queued: items.length,
  };
});
