/* oxlint-disable typescript/promise-function-async -- Direct RPC boundary. */
import { Effect } from "effect";

import { hydrate, Mailbox as ColdMailbox } from "./cold-mailbox.ts";
import { standbyAlarm } from "./replica-alarm.ts";
import { restore } from "./replica-restore.ts";
import { localStatus } from "./replica-status.ts";

export class Mailbox extends ColdMailbox {
  override alarm = standbyAlarm(this.ctx);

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
