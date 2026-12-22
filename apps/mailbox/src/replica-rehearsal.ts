/* oxlint-disable typescript/promise-function-async -- Durable Object RPC methods return the Effect runtime promise directly. */
import { Effect } from "effect";

import { Mailbox as ColdMailbox } from "./cold-mailbox.ts";
import { cellSql, repairStanding } from "./rehearsal-standing.ts";
import { diverge } from "./replica-restore.ts";
import { sqliteStore } from "./sqlite.ts";

export { default } from "./hosted-worker.ts";

export { Agent } from "./rehearsal-agent.ts";

export { AuthTokens } from "./rehearsal-authtokens.ts";

export { Desk } from "./rehearsal-desk.ts";

export { Issuer } from "./rehearsal-issuer.ts";

export class Mailbox extends ColdMailbox {
  constructor(...args: ConstructorParameters<typeof ColdMailbox>) {
    super(args[0], args[1], diverge);
  }

  repairStanding(json: string) {
    const { name } = this.ctx.id;

    if (name === undefined) {
      throw new Error("Unnamed mailbox");
    }

    const sql = cellSql(this.ctx);

    return Effect.runPromise(
      repairStanding(sql, json).pipe(Effect.provide(sqliteStore(sql, name)))
    );
  }
}
