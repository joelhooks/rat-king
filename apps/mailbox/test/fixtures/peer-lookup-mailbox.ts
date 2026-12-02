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
  override observedRegisteredDocument() {
    return this.ctx.id.name ===
      "did:web:missing-mailbox-observer.example.invalid"
      ? Promise.reject(new Error("method not found"))
      : super.observedRegisteredDocument();
  }

  seedLookupDocument(json: string) {
    this.ctx.storage.sql.exec(
      "INSERT INTO metadata (key,value) VALUES ('didDocument',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      json
    );
  }

  lookupAlarm() {
    return this.ctx.storage.getAlarm();
  }
}
