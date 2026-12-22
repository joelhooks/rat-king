import { Effect } from "effect";
import { constant } from "effect/Function";

import { bundle } from "./bundle.ts";
import type { Agent } from "./replica-agent.ts";
import type { AuthTokens } from "./replica-authtokens.ts";
import type { Desk } from "./replica-desk.ts";
import type { Issuer } from "./replica-issuer.ts";
import type { Mailbox } from "./replica-mailbox.ts";
import { drain } from "./replica-queue.ts";
import type { Queue } from "./replica-queue.ts";
import { inspectReplica } from "./replica-status.ts";
import { contract } from "./replica.ts";

export { Mailbox } from "./replica-mailbox.ts";

export { AuthTokens } from "./replica-authtokens.ts";

export { Desk } from "./replica-desk.ts";

export { Issuer } from "./replica-issuer.ts";

export { Agent } from "./replica-agent.ts";

export interface ReplicaBindings {
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
  readonly DESK: DurableObjectNamespace<Desk>;
  readonly ISSUER: DurableObjectNamespace<Issuer>;
  readonly AUTH_TOKENS: DurableObjectNamespace<AuthTokens>;
  readonly AGENT: DurableObjectNamespace<Agent>;
  readonly REPLICA: Queue;
}

const advertise = Effect.fn("Replica.advertise")(function* advertise(
  bucket: Queue
) {
  const held = yield* Effect.promise(constant(bucket.get("contract")));

  if (
    held !== null &&
    (yield* Effect.promise(held.text.bind(held))) === contract
  ) {
    return yield* Effect.void;
  }

  yield* Effect.promise(constant(bucket.put("contract", contract)));

  return yield* Effect.logInfo("REPLICA_CONTRACT_PUBLISHED");
});

export const syncReplica = (env: ReplicaBindings) =>
  advertise(env.REPLICA).pipe(
    Effect.andThen(
      drain(env.REPLICA, (cut, body, digest) => {
        const target = env[cut.binding].getByName(cut.name);

        return Effect.promise(constant(target.restore(body, digest)));
      })
    ),
    Effect.catchCause(() => Effect.fail("REPLICA_SYNC_FAILED"))
  );

export default {
  fetch: (request: Request) =>
    new URL(request.url).pathname === "/.well-known/rat-king/version"
      ? Response.json(bundle)
      : new Response("STANDBY", { status: 503 }),
  scheduled: (
    _controller: Pick<ScheduledController, "cron">,
    env: ReplicaBindings,
    ctx: Pick<ExecutionContext, "waitUntil">
  ) => {
    ctx.waitUntil(
      Effect.runPromise(
        syncReplica(env).pipe(
          Effect.tap((result) => Effect.logInfo("REPLICA_SYNC", result)),
          Effect.tap(() => inspectReplica(env))
        )
      )
    );
  },
};
