import type * as SeedFromMailbox from "@rat-king/lexicon/admin.seedFromMailbox";
import type { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Clock, Effect, Option, Schema } from "effect";

import { carriesPrivateKey, PreservedDocument } from "./issuer-policy.ts";
import type { PreservedDocumentValue } from "./issuer-policy.ts";
import { IssuerStore } from "./issuer-store.ts";
import type {
  BackfillOutcomeValue,
  BackfillSkipReasonValue,
} from "./issuer-store.ts";

export type DirectoryBackfillOutcome = BackfillOutcomeValue;

const privateKeyIn = (json: string) =>
  Option.liftThrowable(carriesPrivateKey)(json);

const judge = (
  json: string,
  did: string
): PreservedDocumentValue | BackfillSkipReasonValue => {
  const tainted = privateKeyIn(json);

  if (Option.isNone(tainted)) {
    return "undecodable";
  }

  if (tainted.value) {
    return "private-key";
  }

  const document = Schema.decodeUnknownOption(
    Schema.fromJsonString(PreservedDocument)
  )(json);

  if (Option.isNone(document)) {
    return "undecodable";
  }

  return document.value.id === did ? document.value : "id-mismatch";
};

export const backfillDocumentJson = (
  json: string,
  write: boolean,
  did: string
) =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((at) =>
      IssuerStore.use((store) =>
        store.transaction((tx): DirectoryBackfillOutcome => {
          const verdict = judge(json, did);

          if (Schema.is(PreservedDocument)(verdict)) {
            return tx.backfillAuthDocument(verdict, at, write);
          }

          if (write) {
            tx.recordBackfillSkip(did, verdict, at);
          }

          return verdict;
        })
      )
    )
  );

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

const seedOutcome = (outcome: DirectoryBackfillOutcome): SeedOutcome => {
  if (outcome === "backfilled") {
    return "seeded";
  }

  return outcome === "id-mismatch" ||
    outcome === "private-key" ||
    outcome === "undecodable"
    ? "invalid"
    : outcome;
};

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
