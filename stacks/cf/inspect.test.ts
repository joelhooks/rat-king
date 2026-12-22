import { expect, it } from "@effect/vitest";
import { Effect, flow, Schema } from "effect";
import { constant } from "effect/Function";

import type { Queue } from "../../apps/mailbox/src/replica-queue.ts";
import { inspectReplica } from "../../apps/mailbox/src/replica-status.ts";

const Kind = Schema.Literals([
  "broken",
  "malformed",
  "misnamed",
  "sound",
  "unwritable",
]);

const Status = Schema.fromJsonString(
  Schema.Struct({
    failed: Schema.optional(Schema.String),
    watermark: Schema.optional(Schema.NullOr(Schema.String)),
  })
);

const mark = "0000000000000001:0000000000000002";

const answers = {
  broken: { failed: "Inspection failed" },
  malformed: undefined,
  misnamed: { failed: "Wrong status cell" },
  sound: { watermark: mark },
  unwritable: undefined,
};

const standing = flow(
  (name: string) =>
    Effect.sync(() => {
      if (name.includes("broken")) {
        throw new Error("Durable Object reset");
      }

      return {
        alarm: null,
        diverged: false,
        name: name.includes("misnamed") ? null : name,
        watermark: mark,
      };
    }),
  Effect.runPromise
);

it.live.prop(
  "every inspection is answered with its cell's standing or a named failure, whatever the others do",
  { kinds: Schema.Array(Kind).check(Schema.isMaxLength(16)) },
  ({ kinds }) =>
    Effect.gen(function* isolated() {
      const cases = kinds.map((kind, index) => {
        const nonce = `01234567-89ab-cdef-0123-${String(index).padStart(12, "0")}`;

        return {
          kind,
          name: `did:web:cfpreview-${kind}-${index}.test.invalid`,
          request: `inspect/${nonce}`,
          status: `status/${nonce}`,
        };
      });

      const store = new Map(
        cases.map(({ kind, name, request }) => [
          request,
          kind === "malformed"
            ? "{"
            : JSON.stringify({ binding: "AUTH_TOKENS", name }),
        ])
      );

      const bucket: Queue = {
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
          constant({
            objects: cases.map(({ request }) => ({
              key: request,
              uploaded: { getTime: constant(0) },
            })),
            truncated: false,
          }),
          Effect.succeed,
          Effect.runPromise
        ),
        put: flow(
          (key: string, value: string | ReadableStream<Uint8Array>) =>
            Effect.sync(() => {
              const refused = cases.some(
                ({ kind, status }) => status === key && kind === "unwritable"
              );

              if (refused || !Schema.is(Schema.String)(value)) {
                throw new Error("R2 overloaded");
              }

              store.set(key, value);

              return { key };
            }),
          Effect.runPromise
        ),
      };

      const namespace = {
        getByName: (name: string) => ({
          get replicaStatus() {
            return standing(name);
          },
        }),
      };

      yield* inspectReplica({
        AGENT: namespace,
        AUTH_TOKENS: namespace,
        DESK: namespace,
        ISSUER: namespace,
        MAILBOX: namespace,
        REPLICA: bucket,
      });

      for (const { kind, request, status } of cases) {
        const saved = store.get(status);

        expect(
          saved === undefined
            ? undefined
            : yield* Schema.decodeEffect(Status)(saved)
        ).toEqual(answers[kind]);
        expect(store.has(request)).toBe(kind === "unwritable");
      }
    }),
  { arbitrary: { runs: 60 } }
);
