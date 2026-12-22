import { expect, it } from "@effect/vitest";
import { Clock, Effect, flow, Schema } from "effect";
import { constant } from "effect/Function";

import type { Queue } from "../../apps/mailbox/src/replica-queue.ts";
import { drain } from "../../apps/mailbox/src/replica-queue.ts";
import { cellKey, pendingKey } from "../../apps/mailbox/src/replica.ts";
import { textDigest } from "../../packages/alchemy-nest/src/files.ts";

const mark = (value: number) =>
  `0000000000000001:${String(value).padStart(16, "0")}`;

it.live.prop(
  "transient errors retain the failed cut and its successors until a later pass confirms the applied head",
  {
    failure: Schema.Literals(["GET", "RPC", "RESET", "HEAD"]),
    position: Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: 1 })),
  },
  ({ failure, position }) =>
    Effect.gen(function* retry() {
      const now = yield* Clock.currentTimeMillis;

      const cell = {
        binding: "AUTH_TOKENS",
        name: "did:web:cfpreview-retry.test.invalid",
      } as const;

      const head = `applied/${textDigest(cellKey(cell))}`;
      const store = new Map<string, string>();

      const keys = [1, 2, 3, 4].map((n) => {
        const snapshot = {
          ...cell,
          data: {},
          previous: n === 1 ? null : mark(n - 1),
          watermark: mark(n),
        };

        const key = pendingKey(snapshot);
        const body = JSON.stringify(snapshot);
        store.set(
          key,
          JSON.stringify({ body, digest: textDigest(body), sampled: now })
        );

        return key;
      });

      let fault = true;

      const queue: Queue = {
        delete: flow(
          (key: string) =>
            Effect.sync(() => {
              store.delete(key);
            }),
          Effect.runPromise
        ),
        get: flow(
          (key: string) =>
            Effect.sync(() => {
              if (fault && failure === "GET" && key === keys[position - 1]) {
                throw new Error("R2 overloaded");
              }

              const value = store.get(key);

              return value === undefined
                ? null
                : Object.assign(new Response(value), {
                    etag: value,
                    size: value.length,
                  });
            }),
          Effect.runPromise
        ),
        list: flow(
          () =>
            Effect.sync(() => ({
              objects: keys.flatMap((key) =>
                store.has(key)
                  ? [{ key, uploaded: { getTime: constant(now) } }]
                  : []
              ),
              truncated: false,
            })),
          Effect.runPromise
        ),
        put: flow(
          (key: string, value: string | ReadableStream<Uint8Array>) =>
            Effect.sync(() => {
              if (!Schema.is(Schema.String)(value)) {
                throw new TypeError("Unexpected poison");
              }

              if (fault && failure === "HEAD" && value === mark(position)) {
                return null;
              }

              store.set(key, value);

              return { key };
            }),
          Effect.runPromise
        ),
      };

      const attempts: string[] = [];
      let current: string | null = null;

      const pass = () =>
        drain(queue, (cut) =>
          Effect.sync(() => {
            attempts.push(cut.watermark);

            if (
              fault &&
              cut.watermark === mark(position) &&
              (failure === "RPC" || failure === "RESET")
            ) {
              throw new Error(
                failure === "RPC"
                  ? "Network connection lost."
                  : "Durable Object reset because its code was updated"
              );
            }

            if (current === cut.watermark) {
              return false;
            }

            expect(cut.previous).toBe(current);
            current = cut.watermark;

            return true;
          })
        );

      expect(yield* pass()).toMatchObject({
        backlog: true,
        examined: position,
        failed: 1,
      });
      expect(attempts).not.toContain(mark(position + 1));
      expect(keys.filter((key) => store.has(key))).toEqual(
        keys.slice(position - 1)
      );
      fault = false;
      expect(yield* pass()).toMatchObject({ backlog: false, failed: 0 });
      expect([...store.entries()]).toEqual([[head, mark(4)]]);
    }),
  { arbitrary: { runs: 12 } }
);

it.live.prop(
  "a cold cell on the next page gets a turn before a hot cell's second cut and backlog counts toward lag",
  {
    age: Schema.Int.check(Schema.isBetween({ maximum: 60_000, minimum: 1000 })),
  },
  ({ age }) =>
    Effect.gen(function* backlog() {
      const now = yield* Clock.currentTimeMillis;

      const hot = Array.from({ length: 301 }, (_, index) => ({
        key: `pending/hot/${String(index).padStart(4, "0")}`,
        uploaded: { getTime: constant(index === 300 ? now - age : now) },
      }));

      const cold = {
        key: "pending/cold/0001",
        uploaded: { getTime: constant(now) },
      };

      const seen: string[] = [];

      const result = yield* drain(
        {
          delete: flow(constant(Effect.void), Effect.runPromise),
          get: flow(
            (key: string) =>
              Effect.sync(() => {
                seen.push(key);

                return null;
              }),
            Effect.runPromise
          ),
          list: flow(
            ({ cursor }: { cursor?: string }) =>
              cursor === undefined
                ? { cursor: "more", objects: hot, truncated: true }
                : { objects: [cold], truncated: false },
            Effect.succeed,
            Effect.runPromise
          ),
          put: flow(constant(Effect.succeed(null)), Effect.runPromise),
        },
        () => Effect.succeed(false)
      );

      expect(seen.slice(0, 2)).toContain(cold.key);
      expect(seen).not.toContain(hot.at(-1)?.key);
      expect(result).toMatchObject({
        backlog: true,
        examined: 300,
        queued: 302,
      });
      expect(result.lagMs).toBeGreaterThanOrEqual(age);
    }),
  { arbitrary: { runs: 5 } }
);

it.live.prop(
  "one pass applies the newest full copy of a cell first, so a cell that refuses every earlier cut catches up however many there are",
  {
    behind: Schema.Literals([0, 1, 5, 320]),
    beyond: Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 0 })),
    earlier: Schema.Boolean,
  },
  ({ behind, beyond, earlier }) =>
    Effect.gen(function* reseeded() {
      const now = yield* Clock.currentTimeMillis;

      const cell = {
        binding: "MAILBOX",
        name: "did:web:cfpreview-reseed.test.invalid",
      } as const;

      const seed = behind + 2;
      const store = new Map<string, string>();

      for (let n = 2; n <= seed + beyond; n += 1) {
        const full = n === seed || (earlier && n === 2);

        const snapshot = {
          ...cell,
          data: {},
          previous: full ? null : mark(n - 1),
          watermark: mark(n),
        };

        const body = JSON.stringify(snapshot);
        store.set(
          pendingKey(snapshot),
          JSON.stringify({ body, digest: textDigest(body), sampled: now })
        );
      }

      const queue: Queue = {
        delete: flow(
          (key: string) =>
            Effect.sync(() => {
              store.delete(key);
            }),
          Effect.runPromise
        ),
        get: flow(
          (key: string) =>
            Effect.sync(() => {
              const value = store.get(key);

              return value === undefined
                ? null
                : Object.assign(new Response(value), {
                    etag: value,
                    size: value.length,
                  });
            }),
          Effect.runPromise
        ),
        list: flow(
          () =>
            Effect.sync(() => ({
              objects: [...store.keys()].flatMap((key) =>
                key.startsWith("pending/")
                  ? [{ key, uploaded: { getTime: constant(now) } }]
                  : []
              ),
              truncated: false,
            })),
          Effect.runPromise
        ),
        put: flow(
          (key: string, value: string | ReadableStream<Uint8Array>) =>
            Effect.sync(() => {
              if (!Schema.is(Schema.String)(value)) {
                throw new TypeError("Unexpected poison");
              }

              store.set(key, value);

              return { key };
            }),
          Effect.runPromise
        ),
      };

      let current = "";

      const pass = () =>
        drain(queue, ({ previous, watermark }) =>
          Effect.sync(() => {
            if (watermark <= current) {
              return false;
            }

            if (
              watermark < mark(seed) ||
              (previous !== null && previous !== current)
            ) {
              throw new Error("Refused by this release");
            }

            current = watermark;

            return true;
          })
        );

      expect(yield* pass()).toMatchObject({ failed: 0 });
      expect(current >= mark(seed)).toBe(true);
      expect(yield* pass()).toMatchObject({ backlog: false, failed: 0 });
      expect([...store.values()]).toEqual([mark(seed + beyond)]);
    }),
  { arbitrary: { runs: 20 } }
);
