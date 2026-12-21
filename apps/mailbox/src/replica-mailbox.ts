import { Effect, flow } from "effect";

import type { Bindings } from "./bindings.ts";
import * as Hosted from "./hosted-worker.ts";
import { readCut } from "./replica-queue.ts";
import type { ObjectReader } from "./replica-queue.ts";
import { restore } from "./replica-restore.ts";
import { fauxCell } from "./replica.ts";

export class Mailbox extends Hosted.Mailbox {
  constructor(
    ctx: DurableObjectState,
    env: Bindings & { readonly REPLICA: ObjectReader }
  ) {
    super(ctx, env);
    const { name } = ctx.id;

    if (name === undefined || !fauxCell({ binding: "MAILBOX", name })) {
      return;
    }

    const [stored] = ctx.storage.sql.exec(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='replica_head'"
    );

    if (stored !== undefined) {
      return;
    }

    const hydrate = () =>
      Effect.gen(function* hydrateMailbox() {
        const seed = yield* readCut(env.REPLICA, `cold/${name}`);

        if (seed !== null) {
          restore(ctx, "MAILBOX", seed.body, seed.digest);
        }
      }).pipe(Effect.catchCause(() => Effect.fail("COLD_RESTORE_FAILED")));

    void ctx.blockConcurrencyWhile(flow(hydrate, Effect.runPromise));
  }

  restore(body: string, digest: string) {
    return restore(this.ctx, "MAILBOX", body, digest);
  }
}
