/* oxlint-disable typescript/promise-function-async -- Durable Object returns the Effect runtime Promise. */
import { Effect } from "effect";

import {
  document,
  identity,
} from "../../../../packages/mailbox-client/test/identity.ts";
import { Mailbox as LiveMailbox } from "../../src/worker.ts";

export const candidateDocument = (did: string) =>
  identity(did).pipe(Effect.flatMap(document));

export class Mailbox extends LiveMailbox {
  override registeredDocument() {
    return Effect.runPromise(
      candidateDocument(
        this.ctx.id.name ?? "did:web:missing.example.invalid"
      ).pipe(Effect.map(JSON.stringify))
    );
  }
}
