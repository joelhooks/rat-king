/* oxlint-disable typescript/promise-function-async -- Direct RPC boundary. */
import { Effect } from "effect";

import { hydrate, Mailbox as ColdMailbox } from "./cold-mailbox.ts";
import { standbyAlarm } from "./replica-alarm.ts";
import { restore } from "./replica-restore.ts";
import { localStatus } from "./replica-status.ts";
import { optional } from "./replica.ts";

export class Mailbox extends ColdMailbox {
  override alarm = standbyAlarm(this.ctx);

  constructor(...args: ConstructorParameters<typeof ColdMailbox>) {
    const [ctx, env, activated] = args;

    super(ctx, { ...env, HOSTED_AGENTS: "[]" }, activated);

    for (const name of optional.MAILBOX) {
      ctx.storage.sql.exec(`DROP TABLE IF EXISTS ${name}`);
    }
  }

  get replicaStatus() {
    return hydrate(this.ctx, this.replica).pipe(
      Effect.mapError((reason) => new Error(reason)),
      Effect.andThen(Effect.promise(localStatus.bind(null, this.ctx))),
      Effect.runPromise
    );
  }

  restore(body: string, digest: string) {
    return hydrate(this.ctx, this.replica).pipe(
      Effect.ignore,
      Effect.map(() => restore(this.ctx, "MAILBOX", body, digest)),
      Effect.runPromise
    );
  }
}
