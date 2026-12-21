import { Clock, Effect, flow, Option, Schema } from "effect";
import { constant } from "effect/Function";

import type { Queue } from "./replica-queue.ts";
import type { ReplicaBindings } from "./replica-worker.ts";
import { Cell, fauxCell } from "./replica.ts";
import { trafficDid } from "./traffic-store.ts";

export const localStatus = flow(
  (ctx: DurableObjectState) =>
    Effect.gen(function* readLocal() {
      const alarm = yield* Effect.promise(
        ctx.storage.getAlarm.bind(ctx.storage, {})
      );

      const { sql } = ctx.storage;

      const tables = new Set(
        Array.from(
          sql.exec(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('replica_head','replica_diverged')"
          ),
          (row) => row.name
        )
      );

      const [head] = tables.has("replica_head")
        ? sql.exec("SELECT watermark FROM replica_head WHERE id=1")
        : [];

      const diverged =
        tables.has("replica_diverged") &&
        sql.exec("SELECT id FROM replica_diverged").toArray().length !== 0;

      return {
        alarm,
        diverged,
        name: ctx.id.name ?? null,
        watermark: head?.watermark ?? null,
      };
    }),
  Effect.runPromise
);

const RequestBody = Schema.fromJsonString(
  Schema.Struct({ ...Cell.fields, challenge: Schema.optional(Schema.Boolean) })
);

const probe = Effect.fn("Replica.challenge")(function* challenge(
  bucket: Queue,
  nonce: string
) {
  const key = `challenge/${nonce}/${yield* Clock.currentTimeNanos}`;
  const create = { onlyIf: { etagDoesNotMatch: "*" } };

  const first = yield* Effect.promise(
    constant(bucket.put(key, "first", create))
  );

  if (first === null) {
    return yield* Effect.fail("Challenge create failed");
  }

  const saved = yield* Effect.promise(constant(bucket.get(key)));

  if (
    saved === null ||
    (yield* Effect.promise(saved.text.bind(saved))) !== "first"
  ) {
    return yield* Effect.fail("Challenge read failed");
  }

  const again = yield* Effect.promise(
    constant(bucket.put(key, "duplicate", create))
  );

  const matching = { onlyIf: { etagMatches: saved.etag } };

  const next = yield* Effect.promise(
    constant(bucket.put(key, "second", matching))
  );

  const stale = yield* Effect.promise(
    constant(bucket.put(key, "stale", matching))
  );

  if (again !== null || next === null || stale !== null) {
    return yield* Effect.fail("Unsupported R2 conditions");
  }

  return yield* Effect.promise(constant(bucket.delete(key)));
});

export const inspectReplica = Effect.fn("Replica.inspect")(function* inspect(
  env: ReplicaBindings
) {
  const bucket = env.REPLICA;

  const page = yield* Effect.promise(
    constant(bucket.list({ limit: 16, prefix: "inspect/" }))
  );

  const discard = Effect.fn("Replica.discardInspection")(function* discard(
    key: string
  ) {
    yield* Effect.logWarning("REPLICA_INVALID_INSPECTION");
    yield* Effect.promise(constant(bucket.delete(key)));
  });

  for (const { key } of page.objects) {
    if (!key.startsWith("inspect/")) {
      continue;
    }

    if (!/^inspect\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(key)) {
      yield* discard(key);
      continue;
    }

    const item = yield* Effect.promise(constant(bucket.get(key)));

    if (item === null) {
      continue;
    }

    const decoded =
      item.size > 1024
        ? Option.none()
        : Schema.decodeOption(RequestBody)(
            yield* Effect.promise(item.text.bind(item))
          );

    if (Option.isNone(decoded)) {
      yield* discard(key);
      continue;
    }

    const request = decoded.value;

    if (
      !fauxCell(request) &&
      !(request.binding === "MAILBOX" && request.name === trafficDid)
    ) {
      yield* discard(key);
      continue;
    }

    const status = yield* Effect.promise(
      constant(env[request.binding].getByName(request.name).replicaStatus)
    );

    if (status.name !== request.name) {
      return yield* Effect.fail("Wrong status cell");
    }

    if (request.challenge === true) {
      yield* probe(bucket, key.slice(8));
    }

    const sampled = yield* Clock.currentTimeMillis;

    const saved = yield* Effect.promise(
      constant(
        bucket.put(
          `status/${key.slice(8)}`,
          JSON.stringify({ ...request, ...status, sampled })
        )
      )
    );

    if (saved === null) {
      return yield* Effect.fail("Failed to publish status");
    }

    yield* Effect.promise(constant(bucket.delete(key)));
  }

  return yield* Effect.void;
});
