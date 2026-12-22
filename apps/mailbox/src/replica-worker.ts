import { Clock, Effect } from "effect";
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
import { beacon, lastPass } from "./replica.ts";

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
  bucket: Queue,
  pass: ReturnType<typeof lastPass>
) {
  const now = yield* Clock.currentTimeMillis;

  return yield* Effect.promise(
    constant(bucket.put("contract", beacon(now, pass)))
  );
});

export const syncReplica = Effect.fn("Replica.sync")(
  function* syncReplica(env: ReplicaBindings) {
    const bucket = env.REPLICA;
    const held = yield* Effect.promise(constant(bucket.get("contract")));

    yield* advertise(
      bucket,
      held === null
        ? undefined
        : lastPass(yield* Effect.promise(held.text.bind(held)))
    );

    const drained = yield* drain(bucket, (cut, body, digest, parts) =>
      Effect.promise(
        constant(
          cut.binding === "ISSUER"
            ? env.ISSUER.getByName(cut.name).restore(body, digest, parts)
            : env[cut.binding].getByName(cut.name).restore(body, digest)
        )
      )
    );

    const { failed, lagMs, queued } = drained;

    const poison = yield* Effect.promise(
      constant(bucket.list({ limit: 1, prefix: "poison/" }))
    );

    yield* advertise(bucket, {
      failed,
      finished: yield* Clock.currentTimeMillis,
      lagMs,
      quarantined: poison.objects.length > 0,
      queued,
    });

    return drained;
  },
  Effect.catchCause(() =>
    Effect.logError("REPLICA_SYNC_FAILED", { reason: "Pass failed" }).pipe(
      Effect.andThen(Effect.fail("REPLICA_SYNC_FAILED"))
    )
  )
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
          Effect.ensuring(Effect.orDie(inspectReplica(env)))
        )
      )
    );
  },
};
