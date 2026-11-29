import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as DirectoryDocuments from "@rat-king/lexicon/admin.getDirectoryDocuments";
import * as DocumentBackfills from "@rat-king/lexicon/admin.listDocumentBackfills";
import * as Names from "@rat-king/lexicon/identity.listNames";
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import { expect } from "vitest";

import { writeSnapshot } from "../../../ratking-cli/src/snapshot.ts";
import { Caller } from "../../src/caller.ts";
import {
  backfillDocumentJson,
  seedFromMailbox,
} from "../../src/directory-backfill.ts";
import { fingerprint } from "../../src/issuer-policy.ts";
import type { PublicDocument } from "../../src/issuer-policy.ts";
import { IssuerStore, issuerStore } from "../../src/issuer-store.ts";
import {
  DocumentRegistry,
  issuerHandlers,
  issuerRoute,
  NamedCell,
} from "../../src/issuer.ts";
import { applySeedBatch } from "../../src/name-state-seed.ts";
import { testStoreFor } from "../../test/helpers.ts";
import { CliError } from "../identity.ts";
import {
  documentBackfills,
  SEED_BATCH,
  seedDocuments,
  seedFromMailboxDids,
} from "../seed-documents.ts";

const operator = "did:web:operator.example.invalid";

const Row = Schema.Struct({
  issuer: Schema.Literals(["absent", "same", "conflict"]),
  life: Schema.Literals(["live", "statusRetired", "listedRetired"]),
});

type RowValue = typeof Row.Type;

const Rows = Schema.Array(Row).check(Schema.isMaxLength(260));

const didOf = (index: number) => `did:web:n${index}.example.invalid`;

const nameOf = (index: number) => `example/n${index}`;

const documentOf = (index: number, key: string): PublicDocument => ({
  authentication: [`${didOf(index)}#atproto`],
  id: didOf(index),
  keyAgreement: [],
  verificationMethod: [
    {
      controller: didOf(index),
      id: `${didOf(index)}#atproto`,
      publicKeyJwk: { crv: "P-256", kty: "EC", x: key, y: "y" },
    },
  ],
});

const snapshotFiles = (rows: readonly RowValue[]) => {
  const names = rows.map((row, index) => {
    const entry = {
      did: didOf(index),
      document: documentOf(index, `s${index}`),
      name: nameOf(index),
    };

    return row.life === "statusRetired"
      ? { ...entry, status: "retired" }
      : entry;
  });

  const retired = rows.flatMap((row, index) =>
    row.life === "listedRetired"
      ? [{ by: operator, did: didOf(index), name: nameOf(index) }]
      : []
  );

  return {
    namesText: JSON.stringify({
      complete: true,
      names,
      snapshot: "snap",
      total: names.length,
    }),
    retiredText: JSON.stringify({
      complete: true,
      retired,
      snapshot: "snap",
      total: retired.length,
    }),
  };
};

const world = Effect.fn("Test.seedWorld")(function* seedWorld(
  rows: readonly RowValue[]
) {
  const db = yield* testStoreFor(operator);
  const store = issuerStore(db.sql);

  const calls = {
    queried: new Array<readonly string[]>(),
    seeded: new Array<readonly string[]>(),
  };

  const issuerDocument = (did: string) =>
    IssuerStore.use((index) =>
      index.transaction((tx) => tx.authDocument(did))
    ).pipe(Effect.provide(store));

  for (const [index, row] of rows.entries()) {
    if (row.issuer !== "absent") {
      yield* IssuerStore.use((index_) =>
        index_.transaction((tx) => {
          tx.cacheAuthDocument(
            documentOf(index, row.issuer === "same" ? `s${index}` : `c${index}`)
          );
        })
      ).pipe(Effect.provide(store));
    }
  }

  const directory = {
    documents: (dids: readonly string[]) =>
      Effect.sync(() => calls.queried.push(dids)).pipe(
        Effect.andThen(
          issuerRoute({
            input: { dids },
            method: "POST",
            nsid: DirectoryDocuments.Method.nsid,
            params: undefined,
          })
        ),
        Effect.map(
          (response) =>
            Schema.decodeUnknownSync(
              Schema.fromJsonString(DirectoryDocuments.Output)
            )(response.body).documents
        ),
        Effect.provide(
          issuerHandlers({
            config: Option.none(),
            operators: [operator],
            staticDids: new Set(),
          }).pipe(
            Layer.provide(store),
            Layer.provide(Layer.mock(DocumentRegistry, {})),
            Layer.provide(Layer.mock(NamedCell, {})),
            Layer.provide(Layer.succeed(Caller, { did: operator }))
          )
        ),
        Effect.orDie
      ),
    seed: (documents: readonly PublicDocument[]) =>
      Effect.sync(() =>
        calls.seeded.push(documents.map((document) => document.id))
      ).pipe(
        Effect.andThen(
          applySeedBatch(
            JSON.stringify({
              rows: documents.map((document) => ({ document })),
            })
          )
        ),
        Effect.provide(store),
        Effect.flatMap(({ status }) =>
          status === 200
            ? Effect.void
            : Effect.fail(new CliError({ reason: `HTTP ${status}` }))
        )
      ),
  };

  const run = (dryRun: boolean) =>
    seedDocuments({
      ...snapshotFiles(rows),
      directory,
      dryRun,
      runId: "run-1",
    });

  return { calls, directory, issuerDocument, run };
});

const live = (row: RowValue) => row.life === "live";

const indexes = (rows: readonly RowValue[], keep: (row: RowValue) => boolean) =>
  rows.flatMap((row, index) => (keep(row) ? [index] : []));

it.effect.prop(
  "a real run seeds exactly the live documents the Issuer lacks, lists conflicts by name without overwriting them, and a rerun seeds 0",
  [Rows],
  ([rows]) =>
    Effect.gen(function* receipt() {
      const { issuerDocument, run } = yield* world(rows);

      const missing = indexes(
        rows,
        (row) => live(row) && row.issuer === "absent"
      );

      const same = indexes(rows, (row) => live(row) && row.issuer === "same");

      const conflicts = indexes(
        rows,
        (row) => live(row) && row.issuer === "conflict"
      );

      const first = yield* run(false);

      expect(first).toMatchObject({
        alreadyPresent: same.length,
        conflictNames: conflicts.map(nameOf).toSorted(),
        conflicts: conflicts.length,
        dryRun: false,
        runId: "run-1",
        seeded: missing.length,
        totals: {
          dids: indexes(rows, live).length,
          names: rows.length,
          retired: rows.length - indexes(rows, live).length,
        },
      });

      for (const index of [...missing, ...same]) {
        const found = yield* issuerDocument(didOf(index));

        expect(found && fingerprint(found)).toBe(
          fingerprint(documentOf(index, `s${index}`))
        );
      }

      for (const index of conflicts) {
        const found = yield* issuerDocument(didOf(index));

        expect(found && fingerprint(found)).toBe(
          fingerprint(documentOf(index, `c${index}`))
        );
      }

      expect(yield* run(false)).toMatchObject({
        alreadyPresent: missing.length + same.length,
        conflictNames: conflicts.map(nameOf).toSorted(),
        seeded: 0,
      });
    }).pipe(Effect.scoped)
);

it.effect.prop("retired names are never queried or seeded", [Rows], ([rows]) =>
  Effect.gen(function* retired() {
    const { calls, issuerDocument, run } = yield* world(rows);

    yield* run(false);

    const dead = indexes(rows, (row) => row.life !== "live").map(didOf);
    const touched = new Set([...calls.queried, ...calls.seeded].flat());

    expect(dead.filter((did) => touched.has(did))).toEqual([]);

    for (const index of indexes(
      rows,
      (row) => row.life !== "live" && row.issuer === "absent"
    )) {
      expect(yield* issuerDocument(didOf(index))).toBeUndefined();
    }
  }).pipe(Effect.scoped)
);

it.effect.prop(
  "every Issuer query and seed call carries at most 100 DIDs",
  [Rows],
  ([rows]) =>
    Effect.gen(function* batches() {
      const { calls, run } = yield* world(rows);

      yield* run(false);

      expect(
        [...calls.queried, ...calls.seeded].every(
          (batch) => batch.length >= 1 && batch.length <= SEED_BATCH
        )
      ).toBe(true);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a dry run writes nothing and reports the same counts and conflict names the real run then acts on",
  [Rows],
  ([rows]) =>
    Effect.gen(function* dryRun() {
      const { calls, run } = yield* world(rows);
      const dry = yield* run(true);

      expect(calls.seeded).toEqual([]);

      const real = yield* run(false);

      expect(dry).toMatchObject({
        alreadyPresent: real.alreadyPresent,
        conflictNames: real.conflictNames,
        conflicts: real.conflicts,
        dryRun: true,
        missing: real.seeded,
        seeded: 0,
      });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "input carrying a private key field anywhere is refused before any Issuer call",
  [
    Rows.check(Schema.isMinLength(1)),
    Schema.Literals(["names", "retired"]),
    Schema.Literals(["d", "privateKeyJwk", "privateKeyMultibase"]),
  ],
  ([rows, where, field]) =>
    Effect.gen(function* privateKey() {
      const files = snapshotFiles(rows);
      let calls = 0;

      const directory = {
        documents: () => Effect.sync(() => (calls += 1)).pipe(Effect.as([])),
        seed: () => Effect.sync(() => (calls += 1)),
      };

      const tainted =
        where === "names"
          ? {
              ...files,
              namesText: files.namesText.replace(
                '"y":"y"',
                `"y":"y","${field}":"z"`
              ),
            }
          : {
              ...files,
              retiredText: files.retiredText.replace(
                '"complete":true',
                `"complete":true,"${field}":{"x":"z"}`
              ),
            };

      const refusal = yield* seedDocuments({
        ...tainted,
        directory,
        dryRun: false,
        runId: "run-1",
      }).pipe(Effect.flip);

      expect(refusal.reason).toContain("private key field");
      expect(calls).toBe(0);
    }).pipe(Effect.scoped)
);

const SnapshotRow = Schema.Struct({
  issuer: Schema.Literals(["absent", "same"]),
  status: Schema.Literals(["live", "idle", "unknown", "retired"]),
});

it.effect.prop(
  "a bundle written by the real snapshot writer, with service and alsoKnownAs on its documents, seeds what is missing and finds no false conflicts",
  [Schema.Array(SnapshotRow).check(Schema.isMaxLength(40))],
  ([rows]) =>
    Effect.gen(function* writerBundle() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const out = path.join(yield* fs.makeTempDirectoryScoped(), "snapshot");

      const entries = rows.map((row, index) =>
        Schema.decodeUnknownSync(Schema.toEncoded(Names.Entry))({
          did: didOf(index),
          document: {
            ...documentOf(index, `s${index}`),
            alsoKnownAs: [`at://${nameOf(index)}`],
            service: [
              {
                id: "#mailbox",
                serviceEndpoint: "https://mailbox.example.invalid",
                type: "RatKingMailbox",
              },
            ],
          },
          name: nameOf(index),
          status: row.status,
        })
      );

      const retired = rows.flatMap((row, index) =>
        row.status === "retired"
          ? [
              {
                by: operator,
                did: didOf(index),
                name: nameOf(index),
                retiredAt: "2026-01-01T00:00:00Z",
              },
            ]
          : []
      );

      yield* writeSnapshot(
        [
          {
            label: "placement-test",
            names: () => Effect.succeed({ names: entries }),
            retired: () => Effect.succeed({ retired }),
          },
        ],
        out
      );

      const { directory } = yield* world(
        rows.map((row) => ({
          issuer: row.issuer,
          life: row.status === "retired" ? "listedRetired" : "live",
        }))
      );

      const bundle = {
        directory,
        namesText: yield* fs.readFileString(path.join(out, "names.json")),
        retiredText: yield* fs.readFileString(path.join(out, "retired.json")),
        runId: "real-shape",
      };

      const current = rows.filter((row) => row.status !== "retired");

      expect(yield* seedDocuments({ ...bundle, dryRun: false })).toMatchObject({
        alreadyPresent: current.filter((row) => row.issuer === "same").length,
        conflictNames: [],
        seeded: current.filter((row) => row.issuer === "absent").length,
      });
      expect(yield* seedDocuments({ ...bundle, dryRun: false })).toMatchObject({
        alreadyPresent: current.length,
        conflictNames: [],
        seeded: 0,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))
    )
);

it.effect.prop(
  "document-backfills pages the operator read to the end and reports every backfilled DID with the total, and every skipped DID counted under its reason",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 230, minimum: 0 })),
    Schema.Array(
      Schema.Literals(["retired", "id-mismatch", "private-key", "undecodable"])
    ).check(Schema.isMaxLength(20)),
  ],
  ([count, skips]) =>
    Effect.gen(function* backfillPages() {
      const db = yield* testStoreFor(operator);
      const store = issuerStore(db.sql);

      yield* IssuerStore.use((index) =>
        index.transaction((tx) => {
          for (let item = 0; item < count; item += 1) {
            tx.backfillAuthDocument(documentOf(item, `b${item}`), item, true);
          }

          for (const [offset, reason] of skips.entries()) {
            if (reason === "retired") {
              tx.retire({
                by: operator,
                did: didOf(count + offset),
                name: nameOf(count + offset),
                retiredAt: 1,
              });
            }
          }
        })
      ).pipe(Effect.provide(store));

      yield* Effect.forEach(
        skips.entries(),
        ([offset, reason]) => {
          const item = count + offset;
          const document = documentOf(item, `s${item}`);

          const json = {
            "id-mismatch": JSON.stringify(documentOf(item + 1000, "s")),
            "private-key": JSON.stringify({
              ...document,
              privateKeyMultibase: "zprivate",
            }),
            retired: JSON.stringify(document),
            undecodable: "not json",
          }[reason];

          return backfillDocumentJson(json, true, didOf(item)).pipe(
            Effect.provide(store)
          );
        },
        { discard: true }
      );

      const page = (cursor: string | undefined) =>
        issuerRoute({
          input: undefined,
          method: "GET",
          nsid: DocumentBackfills.Method.nsid,
          params: cursor === undefined ? {} : { cursor },
        }).pipe(
          Effect.flatMap((response) =>
            Schema.decodeUnknownEffect(
              Schema.fromJsonString(DocumentBackfills.Output)
            )(response.body)
          ),
          Effect.flatMap(Schema.encodeEffect(DocumentBackfills.Output)),
          Effect.provide(
            issuerHandlers({
              config: Option.none(),
              operators: [operator],
              staticDids: new Set(),
            }).pipe(
              Layer.provide(store),
              Layer.provide(Layer.mock(DocumentRegistry, {})),
              Layer.provide(Layer.mock(NamedCell, {})),
              Layer.provide(Layer.succeed(Caller, { did: operator }))
            )
          ),
          Effect.orDie
        );

      const report = yield* documentBackfills(page);

      expect(report.total).toBe(count);
      expect(report.skipped).toBe(skips.length);
      expect(report.skippedByReason).toEqual(
        Object.fromEntries(
          [...new Set(skips)]
            .toSorted()
            .map((reason) => [
              reason,
              skips.filter((skip) => skip === reason).length,
            ])
        )
      );
      expect(report.backfills.map(({ did }) => did)).toEqual(
        Array.from({ length: count }, (_, item) => didOf(item)).toSorted()
      );
    }).pipe(Effect.scoped)
);

const MailboxRow = Schema.Literals([
  "missing",
  "absent",
  "same",
  "conflict",
  "retired",
  "foreign",
]);

const receiptField = {
  absent: "seeded",
  conflict: "conflicts",
  foreign: "invalid",
  missing: "noMailboxDocument",
  retired: "retired",
  same: "alreadyPresent",
} as const;

it.effect.prop(
  "seed-from-mailbox sends at most 100 DIDs per call, files every requested DID under its outcome once, and a rerun finds the seeded ones present",
  [Schema.Array(MailboxRow).check(Schema.isMaxLength(260)), Schema.Boolean],
  ([rows, dryRun]) =>
    Effect.gen(function* fromMailbox() {
      const db = yield* testStoreFor(operator);
      const store = issuerStore(db.sql);
      const batches = new Array<number>();

      yield* IssuerStore.use((index) =>
        index.transaction((tx) => {
          for (const [item, row] of rows.entries()) {
            if (row === "same") {
              tx.cacheAuthDocument(documentOf(item, `m${item}`));
            }

            if (row === "conflict") {
              tx.cacheAuthDocument(documentOf(item, `i${item}`));
            }

            if (row === "retired") {
              tx.retire({
                by: operator,
                did: didOf(item),
                name: nameOf(item),
                retiredAt: 1,
              });
            }
          }
        })
      ).pipe(Effect.provide(store));

      const mailbox = (did: string) => {
        const item = rows.findIndex((_row, index) => didOf(index) === did);
        const row = rows.at(item);

        return item === -1 || row === undefined || row === "missing"
          ? undefined
          : JSON.stringify(
              documentOf(
                row === "foreign" ? item + rows.length : item,
                `m${item}`
              )
            );
      };

      const run = (dry: boolean) =>
        seedFromMailboxDids({
          call: (dids, batchDry) => {
            batches.push(dids.length);

            return seedFromMailbox(
              { dids, dryRun: batchDry },
              {
                backfill: (json, persist, did) =>
                  backfillDocumentJson(json, persist, did).pipe(
                    Effect.provide(store)
                  ),
                registered: (did) => Effect.succeed(mailbox(did)),
              }
            ).pipe(
              Effect.map((results) => ({ results })),
              Effect.mapError(() => new CliError({ reason: "seed failed" }))
            );
          },
          dids: [...rows.keys(), ...rows.keys()].map(didOf),
          dryRun: dry,
          runId: "run",
        });

      const filed = (field: string) =>
        [...rows.entries()].flatMap(([item, row]) =>
          receiptField[row] === field ? [didOf(item)] : []
        );

      const receipt = yield* run(dryRun);

      expect(batches.every((size) => size <= SEED_BATCH)).toBe(true);
      expect(receipt.requested).toBe(rows.length);

      for (const field of Object.values(receiptField)) {
        expect(receipt[field]).toEqual(filed(field));
      }

      const rerun = yield* run(false);

      expect(rerun.seeded).toEqual(dryRun ? filed("seeded") : []);
      expect(rerun.alreadyPresent).toEqual(
        dryRun
          ? filed("alreadyPresent")
          : [...rows.entries()].flatMap(([item, row]) =>
              row === "same" || row === "absent" ? [didOf(item)] : []
            )
      );
    })
);
