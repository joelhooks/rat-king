import { Effect, flow } from "effect";

import type { Bindings } from "./bindings.ts";
import * as Hosted from "./hosted-worker.ts";
import { knownReason, readCut } from "./replica-queue.ts";
import type { ObjectReader } from "./replica-queue.ts";
import { restore, standing } from "./replica-restore.ts";
import { coldFailure, fauxCell } from "./replica.ts";

export const hydrate = (ctx: DurableObjectState, bucket: ObjectReader) =>
  Effect.gen(function* hydrateMailbox() {
    const { name } = ctx.id;

    if (
      name === undefined ||
      !fauxCell({ binding: "MAILBOX", name }) ||
      standing(ctx).watermark !== null
    ) {
      return;
    }

    const seed = yield* readCut(bucket, `cold/${name}`);

    if (seed !== null) {
      restore(ctx, "MAILBOX", seed.body, seed.digest);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("REPLICA_COLD_FAILED", {
        name: ctx.id.name,
        reason: knownReason(cause) ?? "Read failed",
      }).pipe(Effect.andThen(Effect.fail(coldFailure)))
    )
  );

export class Mailbox extends Hosted.Mailbox {
  protected readonly replica: ObjectReader;

  constructor(
    ctx: DurableObjectState,
    env: Bindings & { readonly REPLICA: ObjectReader },
    activated?: (ctx: DurableObjectState) => void
  ) {
    super(ctx, env);
    this.replica = env.REPLICA;

    const { name } = ctx.id;

    if (
      name === undefined ||
      !fauxCell({ binding: "MAILBOX", name }) ||
      (activated !== undefined && standing(ctx).diverged)
    ) {
      return;
    }

    void ctx.blockConcurrencyWhile(
      flow(
        () =>
          activated === undefined
            ? hydrate(ctx, env.REPLICA).pipe(Effect.ignore)
            : hydrate(ctx, env.REPLICA).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    activated(ctx);
                  })
                )
              ),
        Effect.runPromise
      )
    );
  }
}
