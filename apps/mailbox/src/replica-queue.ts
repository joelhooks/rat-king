import { Clock, Effect, Schema } from "effect";
import { constant } from "effect/Function";

import { fauxCell, maxBytes, Snapshot } from "./replica.ts";

export interface ObjectReader {
  readonly get: (
    key: string
  ) => Promise<{ size: number; text: () => Promise<string> } | null>;
}

export interface Queue extends ObjectReader {
  readonly list: (options: {
    prefix: string;
    limit: number;
  }) => Promise<{ objects: readonly { key: string }[]; truncated: boolean }>;
  readonly delete: (key: string) => Promise<void>;
}

export const readCut = Effect.fn("Replica.readCut")(function* readCut(
  bucket: ObjectReader,
  key: string
) {
  const item = yield* Effect.promise(constant(bucket.get(key)));

  if (item === null) {
    return null;
  }

  if (item.size > maxBytes) {
    throw new Error("Oversize cut");
  }

  const body = yield* Effect.promise(item.text.bind(item));

  const hash = yield* Effect.promise(
    crypto.subtle.digest.bind(
      crypto.subtle,
      "SHA-256",
      new TextEncoder().encode(body)
    )
  );

  const digest = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");

  const snapshot = yield* Schema.decodeEffect(Schema.fromJsonString(Snapshot))(
    body
  );

  if (!fauxCell(snapshot)) {
    throw new Error("Wrong cell");
  }

  return { body, digest, snapshot };
});

export const drain = Effect.fn("Replica.drain")(function* drain(
  bucket: Queue,
  apply: (
    cut: typeof Snapshot.Type,
    body: string,
    digest: string
  ) => Effect.Effect<boolean>
) {
  const page = yield* Effect.promise(
    constant(bucket.list({ limit: 300, prefix: "pending/" }))
  );

  let oldest = yield* Clock.currentTimeMillis;
  let applied = 0;

  for (const { key } of page.objects) {
    const cut = yield* readCut(bucket, key);

    if (cut === null) {
      continue;
    }

    const { snapshot, body, digest } = cut;
    const sampled = Number(key.split("/")[2]);

    if (
      !Number.isSafeInteger(sampled) ||
      sampled < 1 ||
      key !== `pending/${snapshot.watermark}/${sampled}/${digest}`
    ) {
      throw new Error("Corrupt queue");
    }

    oldest = Math.min(oldest, sampled);

    if (yield* apply(snapshot, body, digest)) {
      applied += 1;
    }

    yield* Effect.promise(constant(bucket.delete(key)));
  }

  return {
    applied,
    backlog: page.truncated,
    examined: page.objects.length,
    lagMs: (yield* Clock.currentTimeMillis) - oldest,
  };
});
