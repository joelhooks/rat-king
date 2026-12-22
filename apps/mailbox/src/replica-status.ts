import { Cause, Clock, Effect, flow, Option, Schema } from "effect";
import { constant } from "effect/Function";

import type { Queue } from "./replica-queue.ts";
import { standing } from "./replica-restore.ts";
import type { ReplicaBindings } from "./replica-worker.ts";
import { Cell, coldFailure, fauxCell } from "./replica.ts";
import { trafficDid } from "./traffic-store.ts";

export const localStatus = flow(
  (ctx: DurableObjectState) =>
    Effect.promise(ctx.storage.getAlarm.bind(ctx.storage, {})).pipe(
      Effect.map((alarm) => ({
        alarm,
        name: ctx.id.name ?? null,
        ...standing(ctx),
      }))
    ),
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
  env: Pick<ReplicaBindings, "REPLICA"> &
    Record<
      typeof Cell.Type.binding,
      {
        readonly getByName: (name: string) => {
          readonly replicaStatus: ReturnType<typeof localStatus>;
        };
      }
    >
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

  const answer = Effect.fn("Replica.answerInspection")(function* answer(
    key: string,
    value:
      | { readonly failed: string }
      | (typeof RequestBody.Type & Awaited<ReturnType<typeof localStatus>>)
  ) {
    const sampled = yield* Clock.currentTimeMillis;

    const saved = yield* Effect.promise(
      constant(
        bucket.put(
          `status/${key.slice(8)}`,
          JSON.stringify({ ...value, sampled })
        )
      )
    );

    if (saved === null) {
      return yield* Effect.fail("Failed to publish status");
    }

    return yield* Effect.promise(constant(bucket.delete(key)));
  });

  const examine = Effect.fn("Replica.examine")(function* examine(key: string) {
    if (!/^inspect\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(key)) {
      return yield* discard(key);
    }

    const item = yield* Effect.promise(constant(bucket.get(key)));

    if (item === null) {
      return yield* Effect.void;
    }

    const decoded =
      item.size > 1024
        ? Option.none()
        : Schema.decodeOption(RequestBody)(
            yield* Effect.promise(item.text.bind(item))
          );

    if (Option.isNone(decoded)) {
      return yield* discard(key);
    }

    const request = decoded.value;

    if (
      !fauxCell(request) &&
      !(request.binding === "MAILBOX" && request.name === trafficDid)
    ) {
      return yield* discard(key);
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

    return yield* answer(key, { ...status, ...request });
  });

  for (const { key } of page.objects) {
    if (key.startsWith("inspect/")) {
      yield* examine(key).pipe(
        Effect.catchCause((cause) => {
          const failure = Cause.squash(cause);

          const reason =
            failure instanceof Error && failure.message === coldFailure
              ? coldFailure
              : failure;

          const failed = Schema.is(Schema.String)(reason)
            ? reason
            : "Inspection failed";

          return Effect.logError("REPLICA_INSPECTION_FAILED", {
            key,
            reason: failed,
          }).pipe(Effect.andThen(answer(key, { failed })));
        }),
        Effect.catchCause(() =>
          Effect.logError("REPLICA_INSPECTION_UNANSWERED", { key })
        )
      );
    }
  }

  return yield* Effect.void;
});
