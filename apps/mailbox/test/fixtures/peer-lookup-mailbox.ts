/* oxlint-disable typescript/promise-function-async -- Workerd test RPC adapters. */
import { Effect } from "effect";

import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import { Mailbox as LiveMailbox } from "../../src/worker.ts";

export const candidateDocument = (did: string) =>
  identity(did).pipe(Effect.flatMap(document));

export class Mailbox extends LiveMailbox {
  seedLookupDocument(json: string) {
    this.ctx.storage.sql.exec(
      "INSERT INTO metadata (key,value) VALUES ('didDocument',?)",
      json
    );
  }

  lookupAlarm() {
    return this.ctx.storage.getAlarm();
  }
}
