import { Config, Effect, Redacted, Schema } from "effect";

import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import { DidDocument } from "../../packages/lexicon/src/defs.ts";
import { document, Inputs } from "../../tools/cf-measure/identities.ts";
import { testDid } from "../../tools/cf-measure/model.ts";

export const replicaInputs = Effect.gen(function* replicaInputs() {
  const raw = yield* Config.Redacted("RAT_KING_REPLICA_FIXTURE");

  const inputs = yield* Schema.decodeEffect(Schema.fromJsonString(Inputs))(
    Redacted.value(raw)
  ).pipe(Effect.mapError(() => refuse("Invalid replica fixture")));

  const identities = [inputs.hosted, inputs.service, ...inputs.readers];

  if (
    inputs.readers.length !== 2 ||
    identities.some((item) => !testDid(item.did)) ||
    new Set(identities.map((item) => item.did)).size !== identities.length
  ) {
    return yield* refuse("Expected four distinct faux identities");
  }

  return {
    documents: yield* Schema.decodeUnknownEffect(Schema.Array(DidDocument))(
      identities.map(document)
    ).pipe(Effect.mapError(() => refuse("Invalid fixture documents"))),
    identity: Redacted.make(JSON.stringify([inputs.hosted])),
    inputs,
  };
});
