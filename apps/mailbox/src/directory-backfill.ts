import type * as SeedFromMailbox from "@rat-king/lexicon/admin.seedFromMailbox";
import type { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Clock, Effect, Option, Schema } from "effect";

import { PreservedDocument } from "./issuer-policy.ts";
import { IssuerStore } from "./issuer-store.ts";
import type { BackfillOutcomeValue } from "./issuer-store.ts";

export type DirectoryBackfillOutcome = BackfillOutcomeValue | "invalid";

export const backfillDocumentJson = (
  json: string,
  write: boolean,
  did: string
) => {
  const document = Schema.decodeUnknownOption(
    Schema.fromJsonString(PreservedDocument)
  )(json).pipe(Option.filter((preserved) => preserved.id === did));

  return Option.match(document, {
    onNone: () => Effect.succeed<DirectoryBackfillOutcome>("invalid"),
    onSome: (preserved) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((at) =>
          IssuerStore.use((store) =>
            store.transaction((tx): DirectoryBackfillOutcome =>
              tx.backfillAuthDocument(preserved, at, write)
            )
          )
        )
      ),
  });
};

export interface MailboxSeedPorts {
  readonly registered: (
    did: string
  ) => Effect.Effect<string | undefined, XrpcFailure>;
  readonly backfill: (
    json: string,
    write: boolean,
    did: string
  ) => Effect.Effect<DirectoryBackfillOutcome, XrpcFailure>;
}

type SeedOutcome = SeedFromMailbox.ResultValue["outcome"];

const seedOutcome = (outcome: DirectoryBackfillOutcome): SeedOutcome =>
  outcome === "backfilled" ? "seeded" : outcome;

export const seedFromMailbox = Effect.fn("Directory.seedFromMailbox")(
  function* seedFromMailbox(
    input: { readonly dids: readonly string[]; readonly dryRun: boolean },
    ports: MailboxSeedPorts
  ) {
    return yield* Effect.forEach([...new Set(input.dids)], (did) =>
      ports.registered(did).pipe(
        Effect.flatMap((json) =>
          json === undefined
            ? Effect.succeed<SeedOutcome>("noMailboxDocument")
            : ports
                .backfill(json, !input.dryRun, did)
                .pipe(Effect.map(seedOutcome))
        ),
        Effect.map((outcome) => ({ did, outcome }))
      )
    );
  }
);
