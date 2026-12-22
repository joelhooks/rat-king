import { Clock, Effect, Exit, flow, Schema } from "effect";
import { constant } from "effect/Function";

import type { Queue } from "../../src/replica-queue.ts";
import standby from "../../src/replica-worker.ts";
import type { ReplicaBindings } from "../../src/replica-worker.ts";

const memory = (
  store: Map<string, string>,
  now: number,
  broken: string
): Queue => ({
  delete: flow(
    (key: string) =>
      Effect.sync(() => {
        store.delete(key);
      }),
    Effect.runPromise
  ),
  get: flow((key: string) => {
    const value = store.get(key);

    return Effect.succeed(
      value === undefined
        ? null
        : Object.assign(new Response(value), {
            etag: value,
            size: value.length,
          })
    );
  }, Effect.runPromise),
  list: flow(
    ({ prefix }: { readonly prefix: string }) =>
      prefix === broken
        ? Effect.die("Listing failed")
        : Effect.succeed({
            objects: [...store.keys()].flatMap((key) =>
              key.startsWith(prefix)
                ? [{ key, uploaded: { getTime: constant(now) } }]
                : []
            ),
            truncated: false,
          }),
    Effect.runPromise
  ),
  put: flow(
    (
      key: string,
      value: string | ReadableStream<Uint8Array>,
      options?: Parameters<Queue["put"]>[2]
    ) =>
      Effect.gen(function* put() {
        const held = store.get(key);
        const condition = options?.onlyIf;

        if (
          condition !== undefined &&
          ("etagMatches" in condition
            ? held !== condition.etagMatches
            : held !== undefined)
        ) {
          return null;
        }

        const sent = new Response(value);
        store.set(
          key,
          Schema.is(Schema.String)(value)
            ? value
            : yield* Effect.promise(sent.text.bind(sent))
        );

        return { key };
      }),
    Effect.runPromise
  ),
});

export const scheduledPass = Effect.fn("Test.scheduledPass")(
  function* scheduledPass(
    env: ReplicaBindings,
    objects: Readonly<Record<string, string>>,
    broken: string
  ) {
    const store = new Map(Object.entries(objects));
    const REPLICA = memory(store, yield* Clock.currentTimeMillis, broken);
    const jobs: Promise<unknown>[] = [];

    standby.scheduled(
      { cron: "* * * * *" },
      { ...env, REPLICA },
      {
        waitUntil: (job) => {
          jobs.push(job);
        },
      }
    );

    for (const job of jobs) {
      const ran = yield* Effect.exit(Effect.promise(constant(job)));

      if (Exit.isSuccess(ran) !== (broken === "")) {
        return yield* Effect.die("Unexpected pass result");
      }
    }

    return Object.fromEntries(store);
  }
);
