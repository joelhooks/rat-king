import * as DirectoryDocuments from "@rat-king/lexicon/admin.getDirectoryDocuments";
import * as DocumentBackfills from "@rat-king/lexicon/admin.listDocumentBackfills";
import { Array as Arr, Effect, Schema } from "effect";

import { Document } from "../src/auth.ts";
import { fingerprint } from "../src/issuer-policy.ts";
import { seedNameStateNsid } from "../src/name-state-seed.ts";
import { CliError } from "./identity.ts";
import { operatorCall } from "./retire.ts";
import type { Authority } from "./retire.ts";

export const SEED_BATCH = 100;

type PublicDocument = typeof Document.Type;

const SnapshotNames = Schema.Struct({
  complete: Schema.Literal(true),
  names: Schema.Array(
    Schema.Struct({
      did: Schema.String,
      document: Document,
      name: Schema.String,
      status: Schema.optionalKey(Schema.String),
    })
  ),
  snapshot: Schema.String,
});

const SnapshotRetired = Schema.Struct({
  complete: Schema.Literal(true),
  retired: Schema.Array(Schema.Struct({ name: Schema.String })),
  snapshot: Schema.String,
});

const refuse = (reason: string) => new CliError({ reason });

const privateKeyFields: ReadonlySet<string> = new Set([
  "d",
  "privateKeyJwk",
  "privateKeyMultibase",
]);

const carriesPrivateKey = (text: string) => {
  let found = false;

  JSON.parse(text, (key: string, value: Schema.Json) => {
    found ||= privateKeyFields.has(key);

    return value;
  });

  return found;
};

const parsePublic = <S extends Schema.Top>(
  file: string,
  text: string,
  schema: S
) =>
  Effect.gen(function* parseFile() {
    const tainted = yield* Effect.try({
      catch: () => refuse(`${file} is not JSON`),
      try: () => carriesPrivateKey(text),
    });

    if (tainted) {
      return yield* refuse(
        `${file} carries a private key field (d, privateKeyJwk or privateKeyMultibase); refusing to read it`
      );
    }

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(
      text
    ).pipe(
      Effect.mapError(() => refuse(`${file} is not a complete snapshot file`))
    );
  });

export interface SeedCandidate {
  readonly did: string;
  readonly document: PublicDocument;
  readonly names: readonly string[];
}

export const liveCandidates = Effect.fn("SeedDocuments.liveCandidates")(
  function* liveCandidates(namesText: string, retiredText: string) {
    const names = yield* parsePublic("names.json", namesText, SnapshotNames);

    const retired = yield* parsePublic(
      "retired.json",
      retiredText,
      SnapshotRetired
    );

    if (names.snapshot !== retired.snapshot) {
      return yield* refuse(
        "names.json and retired.json come from different snapshots"
      );
    }

    const dead = new Set(retired.retired.map(({ name }) => name));
    const byDid = new Map<string, SeedCandidate>();

    const live = names.names.filter(
      (entry) => entry.status !== "retired" && !dead.has(entry.name)
    );

    for (const entry of live) {
      if (entry.document.id !== entry.did) {
        return yield* refuse(
          `Snapshot document for ${entry.name} does not belong to its DID`
        );
      }

      const prior = byDid.get(entry.did);

      if (
        prior !== undefined &&
        fingerprint(prior.document) !== fingerprint(entry.document)
      ) {
        return yield* refuse(
          `Snapshot names ${prior.names.join(", ")} and ${entry.name} share a DID with different documents`
        );
      }

      byDid.set(entry.did, {
        did: entry.did,
        document: entry.document,
        names: [...(prior?.names ?? []), entry.name],
      });
    }

    return {
      candidates: [...byDid.values()],
      names: names.names.length,
      retired: names.names.length - live.length,
      snapshot: names.snapshot,
    };
  }
);

export interface DirectoryPort<R> {
  readonly documents: (
    dids: readonly string[]
  ) => Effect.Effect<readonly PublicDocument[], CliError, R>;
  readonly seed: (
    documents: readonly PublicDocument[]
  ) => Effect.Effect<void, CliError, R>;
}

export const seedDocuments = Effect.fn("SeedDocuments.run")(
  function* seedDocuments<R>(input: {
    readonly namesText: string;
    readonly retiredText: string;
    readonly dryRun: boolean;
    readonly runId: string;
    readonly directory: DirectoryPort<R>;
  }) {
    const plan = yield* liveCandidates(input.namesText, input.retiredText);
    const present = new Map<string, PublicDocument>();

    for (const batch of Arr.chunksOf(plan.candidates, SEED_BATCH)) {
      const found = yield* input.directory.documents(
        batch.map(({ did }) => did)
      );

      for (const document of found) {
        present.set(document.id, document);
      }
    }

    const conflicts = plan.candidates.filter((candidate) => {
      const known = present.get(candidate.did);

      return (
        known !== undefined &&
        fingerprint(known) !== fingerprint(candidate.document)
      );
    });

    const missing = plan.candidates.filter(
      (candidate) => !present.has(candidate.did)
    );

    const counts = {
      alreadyPresent:
        plan.candidates.length - missing.length - conflicts.length,
      conflicts: conflicts.length,
      missing: missing.length,
    };

    const totals = {
      dids: plan.candidates.length,
      names: plan.names,
      retired: plan.retired,
    };

    const conflictNames = conflicts.flatMap(({ names }) => names).toSorted();

    if (input.dryRun) {
      return {
        conflictNames,
        dryRun: true,
        runId: input.runId,
        snapshot: plan.snapshot,
        totals,
        ...counts,
        seeded: 0,
      };
    }

    yield* Effect.forEach(
      Arr.chunksOf(missing, SEED_BATCH),
      (batch, index) =>
        input.directory.seed(batch.map(({ document }) => document)).pipe(
          Effect.mapError(
            (error) =>
              new CliError({
                reason: `${error.reason}; ${index * SEED_BATCH} documents were seeded before this batch; rerunning the same snapshot is safe`,
              })
          )
        ),
      { discard: true }
    );

    return {
      dryRun: false,
      runId: input.runId,
      snapshot: plan.snapshot,
      totals,
      ...counts,
      conflictNames,
      seeded: missing.length,
    };
  }
);

const SeedAccepted = Schema.Struct({ ok: Schema.Literal(true) });

export const issuerDirectory = (authority: Authority) => ({
  documents: (dids: readonly string[]) =>
    operatorCall(
      authority,
      {
        input: { dids },
        method: "POST",
        nsid: DirectoryDocuments.Method.nsid,
        params: undefined,
      },
      DirectoryDocuments.Output
    ).pipe(
      Effect.flatMap((output) =>
        Schema.decodeUnknownEffect(Schema.Array(Document))(
          output.documents
        ).pipe(
          Effect.mapError(() =>
            refuse("Issuer answered with an invalid document")
          )
        )
      )
    ),
  seed: (documents: readonly PublicDocument[]) =>
    operatorCall(
      authority,
      {
        input: { rows: documents.map((document) => ({ document })) },
        method: "POST",
        nsid: seedNameStateNsid,
        params: undefined,
      },
      SeedAccepted
    ).pipe(Effect.asVoid),
});

export const documentBackfills = Effect.fn("SeedDocuments.backfills")(
  function* documentBackfills<R>(
    page: (
      cursor: string | undefined
    ) => Effect.Effect<typeof DocumentBackfills.Output.Encoded, CliError, R>
  ) {
    const backfills = new Array<{ did: string; backfilledAt: string }>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let total = 0;

    do {
      const body = yield* page(cursor);

      ({ cursor, total } = body);
      backfills.push(
        ...body.backfills.map(({ backfilledAt, did }) => ({
          backfilledAt,
          did,
        }))
      );

      if (cursor !== undefined && seen.has(cursor)) {
        return yield* refuse("listDocumentBackfills repeated a cursor");
      }

      if (cursor !== undefined) {
        seen.add(cursor);
      }
    } while (cursor !== undefined);

    return { backfills, total };
  }
);

export const issuerBackfillPage =
  (authority: Authority) => (cursor: string | undefined) =>
    operatorCall(
      authority,
      {
        input: undefined,
        method: "GET",
        nsid: DocumentBackfills.Method.nsid,
        params: cursor === undefined ? {} : { cursor },
      },
      DocumentBackfills.Output
    );
