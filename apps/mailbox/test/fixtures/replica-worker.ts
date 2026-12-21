import { Effect, flow, Schema } from "effect";
import { constant } from "effect/Function";

import { syncReplica } from "../../src/replica-worker.ts";
import type { ReplicaBindings } from "../../src/replica-worker.ts";
import type { Mailbox } from "./replica-mailbox.ts";

export { Mailbox } from "./replica-mailbox.ts";

export { Agent, AuthTokens, Desk, Issuer } from "../../src/replica-worker.ts";

const Input = Schema.Struct({
  name: Schema.String,
  objects: Schema.Record(Schema.String, Schema.String),
  probe: Schema.String,
});

export default {
  fetch: flow(
    (
      request: Request,
      env: { MAILBOX: DurableObjectNamespace<Mailbox> } & ReplicaBindings
    ) =>
      Effect.gen(function* testReplica() {
        if (request.method !== "POST") {
          return new Response(null, { status: 405 });
        }

        const { name, objects, probe } = yield* Schema.decodeUnknownEffect(
          Input
        )(yield* Effect.promise(request.json.bind(request)));

        const stub: DurableObjectStub<Mailbox> = env.MAILBOX.getByName(name);
        const cold = yield* Effect.promise(constant(stub.probe()));

        const lookup = (key: string) => {
          const value = objects[key];

          return value === undefined
            ? null
            : Object.assign(new Response(value), { size: value.length });
        };

        const synced = yield* syncReplica({
          ...env,
          REPLICA: {
            delete: flow(constant(Effect.void), Effect.runPromise),
            get: flow(lookup, Effect.succeed, Effect.runPromise),
            list: flow(
              constant({
                objects: Object.keys(objects).map((key) => ({ key })),
                truncated: false,
              }),
              Effect.succeed,
              Effect.runPromise
            ),
          },
        });

        const auth = env.AUTH_TOKENS.getByName(name);

        const accepted = yield* Effect.promise(
          constant(auth.consume("fixture", probe, 100, 0))
        );

        return Response.json({ ...synced, accepted, cold });
      }).pipe(
        Effect.catchCause(() =>
          Effect.succeed(new Response(null, { status: 409 }))
        )
      ),
    Effect.runPromise
  ),
};
