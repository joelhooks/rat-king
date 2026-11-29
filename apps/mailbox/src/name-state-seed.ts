import { Effect, Option, Schema } from "effect";

import { PreservedDocument } from "./issuer-policy.ts";
import { IssuerStore } from "./issuer-store.ts";
import { NameState } from "./name-state.ts";

export const seedNameStateNsid = "sh.mschf.ratking.admin.seedNameState";

export const SeedRow = Schema.Struct({
  document: Schema.optionalKey(PreservedDocument),
  state: Schema.optionalKey(NameState),
}).check(
  Schema.makeFilter(
    ({ document, state }) =>
      (document !== undefined || state !== undefined) &&
      (document === undefined ||
        state === undefined ||
        document.id === state.did),
    { expected: "a document, a state, or both for the same DID" }
  )
);

export type SeedRowValue = typeof SeedRow.Type;

export const seedRowDid = (row: SeedRowValue) =>
  row.state?.did ?? row.document?.id ?? "";

export const SeedBatch = Schema.Struct({
  rows: Schema.Array(SeedRow).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(100)
  ),
});

export const applySeedBatch = (json: string) => {
  const batch = Schema.decodeUnknownOption(Schema.fromJsonString(SeedBatch), {
    onExcessProperty: "error",
  })(json);

  if (Option.isNone(batch)) {
    return Effect.succeed({ status: 400 });
  }

  return IssuerStore.use((store) =>
    store.transaction((tx) => {
      for (const { document, state } of batch.value.rows) {
        if (document !== undefined) {
          tx.cacheAuthDocument(document);
        }

        if (state !== undefined) {
          tx.observe(state);
        }
      }

      return { status: 200 };
    })
  ).pipe(
    Effect.catchTag("XrpcFailure", ({ status }) => Effect.succeed({ status }))
  );
};
