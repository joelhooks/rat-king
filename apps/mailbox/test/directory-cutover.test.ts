/* oxlint-disable typescript/promise-function-async -- Fake DO RPC adapters return the Effect runtime promise directly. */
import { it } from "@effect/vitest";
import * as DirectoryDocuments from "@rat-king/lexicon/admin.getDirectoryDocuments";
import * as DocumentBackfills from "@rat-king/lexicon/admin.listDocumentBackfills";
import * as ResolveRecipient from "@rat-king/lexicon/identity.resolveRecipient";
import { DidResolver } from "@rat-king/mailbox-client";
import { Arbitrary, Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  document as publicDocumentOf,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { Document } from "../src/auth.ts";
import { Caller } from "../src/caller.ts";
import {
  BOOTSTRAP_TTL_MILLIS,
  documentsLayer,
  peerDocument,
} from "../src/documents.ts";
import { AgentName, fingerprint, nameDid } from "../src/issuer-policy.ts";
import type { PublicDocument } from "../src/issuer-policy.ts";
import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
import type { IssuerTransaction } from "../src/issuer-store.ts";
import {
  DocumentRegistry,
  issuerHandlers,
  issuerRoute,
  NamedCell,
} from "../src/issuer.ts";
import { directoryMode } from "../src/list-names.ts";
import { testStoreFor } from "./helpers.ts";

const didTemplate = "did:web:{agent}.pi.example.invalid";

const requester = "did:web:desk.example.invalid";

const operator = "did:web:operator.example.invalid";

const host = "did:web:host.example.invalid";

const ResolvedBody = Schema.fromJsonString(
  Schema.Struct({
    did: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
  })
);

const world = Effect.fn("Test.cutoverWorld")(function* cutoverWorld(options: {
  readonly views?: string;
  readonly issuerBound?: boolean;
  readonly failBootstrap?: boolean;
  readonly failBackfill?: boolean;
  readonly marker?: boolean;
}) {
  const db = yield* testStoreFor(host);
  const store = issuerStore(db.sql);
  const context = yield* Effect.context();
  // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- The adapters under test speak Promise DO RPC.
  const run = Effect.runPromiseWith(context);

  const calls = {
    backfill: new Array<string>(),
    bootstrap: 0,
    cell: new Array<string>(),
    issuer: new Array<string>(),
    mailbox: new Array<string>(),
  };

  const mailboxDocuments = new Map<string, string>();

  const inStore = <A>(operation: (tx: IssuerTransaction) => A) =>
    IssuerStore.use((index) => index.transaction(operation)).pipe(
      Effect.provide(store)
    );

  if (options.marker === true) {
    yield* inStore((tx) => tx.directoryBootstrap("projected"));
  }

  const issuer = {
    getByName: () => ({
      backfillDirectoryDocument: (json: string) => {
        const document = Schema.decodeUnknownSync(
          Schema.fromJsonString(Document)
        )(json);

        calls.backfill.push(document.id);

        return options.failBackfill === true
          ? Promise.reject(new Error("issuer write failed"))
          : run(inStore((tx) => tx.backfillAuthDocument(document, 1)));
      },
      directoryBootstrap: (flags?: string) => {
        calls.bootstrap += 1;

        return options.failBootstrap === true
          ? Promise.reject(new Error("issuer down"))
          : run(inStore((tx) => tx.directoryBootstrap(directoryMode(flags))));
      },
      directoryDocument: (did: string) => {
        calls.issuer.push(did);

        return run(
          inStore((tx) => {
            const found = tx.authDocument(did);

            return found === undefined ? undefined : JSON.stringify(found);
          })
        );
      },
    }),
  };

  const base = {
    DID_DOCUMENTS: "[]",
    MAILBOX: {
      getByName: (did: string) => {
        calls.mailbox.push(did);

        return {
          registeredDocument: () => Promise.resolve(mailboxDocuments.get(did)),
        };
      },
    },
  };

  const bound =
    options.issuerBound === false ? base : { ...base, ISSUER: issuer };

  const env =
    options.views === undefined
      ? bound
      : { ...bound, NAME_STATE_VIEWS: options.views };

  const route = (
    request: Parameters<typeof issuerRoute>[0],
    caller = requester
  ) =>
    issuerRoute(request).pipe(
      Effect.provide(
        issuerHandlers({
          config: Option.some({ didTemplate, reserved: [] }),
          operators: [operator],
          staticDids: new Set(),
        }).pipe(
          Layer.provide(store),
          Layer.provide(Layer.mock(DocumentRegistry, {})),
          Layer.provide(
            Layer.mock(NamedCell, {
              current: (did) =>
                Effect.sync(() => calls.cell.push(did)).pipe(
                  Effect.andThen(
                    inStore((tx) => {
                      const entry = tx
                        .retired("", 100)
                        .find((row) => row.did === did);

                      return entry === undefined
                        ? undefined
                        : {
                            by: entry.by,
                            name: entry.name,
                            retiredAt: entry.retiredAt,
                          };
                    })
                  )
                ),
            })
          ),
          Layer.provide(Layer.succeed(Caller, { did: caller }))
        )
      )
    );

  const resolveName = (name: string) =>
    route({
      input: undefined,
      method: "GET",
      nsid: ResolveRecipient.Method.nsid,
      params: { name },
    }).pipe(
      Effect.map((response) => ({
        ...Schema.decodeUnknownSync(ResolvedBody)(response.body),
        status: response.status,
      }))
    );

  const signer = (did: string) =>
    DidResolver.use((resolver) =>
      resolver.resolve(did, `${did}#atproto`, "authentication")
    ).pipe(Effect.provide(documentsLayer(env)));

  const seedUnlisted = (document: PublicDocument) =>
    inStore((tx) => {
      tx.cacheAuthDocument(document);
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() =>
          mailboxDocuments.set(document.id, JSON.stringify(document))
        )
      )
    );

  const issuerDocument = (did: string) => inStore((tx) => tx.authDocument(did));

  const backfills = () =>
    inStore((tx) => tx.documentBackfills("", 100).map(({ did }) => did));

  return {
    backfills,
    calls,
    env,
    inStore,
    issuerDocument,
    mailboxDocuments,
    resolveName,
    route,
    seedUnlisted,
    signer,
  };
});

const keyed = (name: string) =>
  identity(nameDid(didTemplate, name)).pipe(Effect.flatMap(publicDocumentOf));

it.effect.prop(
  "after cutover, by names, degraded or projected flag or by durable marker, an unregistered signer is refused 401 NotRegistered after one issuer lookup with no backfill and no mailbox wake",
  [
    Arbitrary.schema(AgentName),
    Schema.Literals(["names", "degraded", "projected", "marker"]),
  ],
  ([name, cutover]) =>
    Effect.gen(function* unregisteredSigner() {
      const { calls, signer } = yield* world(
        cutover === "marker" ? { marker: true } : { views: cutover }
      );

      const did = nameDid(didTemplate, name);
      const refusal = yield* signer(did).pipe(Effect.flip);

      expect(refusal.error).toBe("NotRegistered");
      expect(refusal.status).toBe(401);
      expect(calls.issuer).toEqual([did]);
      expect(calls.backfill).toEqual([]);
      expect(calls.mailbox).toEqual([]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "with the flag unset a failed Issuer cutover check falls back to one mailbox lookup and the signer authenticates",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* failOpen() {
      const { calls, mailboxDocuments, signer } = yield* world({
        failBootstrap: true,
      });

      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));
      yield* signer(document.id);

      expect(calls.issuer).toEqual([]);
      expect(calls.mailbox).toEqual([document.id]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "with the flag set a failed Issuer cutover check refuses 503 and wakes no mailbox",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* failClosed() {
      const { calls, mailboxDocuments, signer } = yield* world({
        failBootstrap: true,
        views: "names",
      });

      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));

      const refusal = yield* signer(document.id).pipe(Effect.flip);

      expect(refusal.error).toBe("MailboxUnavailable");
      expect(refusal.status).toBe(503);
      expect(calls.mailbox).toEqual([]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "after cutover a seeded signer authenticates with exactly one mailbox touch",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* seededSigner() {
      const { calls, seedUnlisted, signer } = yield* world({ views: "names" });
      const document = yield* keyed(name);

      yield* seedUnlisted(document);
      yield* signer(document.id);

      expect(calls.issuer).toEqual([document.id]);
      expect(calls.backfill).toEqual([]);
      expect(calls.mailbox).toEqual([document.id]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "before cutover a Mailbox-only signer authenticates through its mailbox, is written through to the Issuer once, and is counted as a backfill",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* readThrough() {
      const { backfills, calls, issuerDocument, mailboxDocuments, signer } =
        yield* world({});

      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));
      yield* signer(document.id);
      yield* signer(document.id);

      expect(calls.issuer).toEqual([]);
      expect(calls.mailbox).toEqual([document.id, document.id]);
      expect(calls.backfill).toEqual([document.id]);
      expect(yield* issuerDocument(document.id)).toEqual(document);
      expect(yield* backfills()).toEqual([document.id]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "listDocumentBackfills pages every backfilled DID with the total to an operator and refuses anyone else with 403",
  [
    Arbitrary.schema(
      Schema.Array(AgentName).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(8)
      )
    ),
    Schema.Boolean,
  ],
  ([names, asOperator]) =>
    Effect.gen(function* backfillRead() {
      const { mailboxDocuments, route, signer } = yield* world({});
      const unique = [...new Set(names)];

      for (const name of unique) {
        const document = yield* keyed(name);

        mailboxDocuments.set(document.id, JSON.stringify(document));
        yield* signer(document.id);
      }

      const page = (cursor?: string) =>
        route(
          {
            input: undefined,
            method: "GET",
            nsid: DocumentBackfills.Method.nsid,
            params: cursor === undefined ? { limit: 3 } : { cursor, limit: 3 },
          },
          asOperator ? operator : requester
        );

      if (!asOperator) {
        expect((yield* page()).status).toBe(403);

        return;
      }

      const seen = new Array<string>();
      let cursor: string | undefined;

      do {
        const body = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(DocumentBackfills.Output)
        )((yield* page(cursor)).body);

        expect(body.total).toBe(unique.length);
        seen.push(...body.backfills.map(({ did }) => did));
        ({ cursor } = body);
      } while (cursor !== undefined);

      expect(seen).toEqual(
        unique.map((name) => nameDid(didTemplate, name)).toSorted()
      );
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "before cutover a backfill never overwrites a different Issuer document and the signer still authenticates",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* conflict() {
      const { backfills, inStore, issuerDocument, mailboxDocuments, signer } =
        yield* world({});

      const document = yield* keyed(name);
      const other = yield* keyed(name);

      yield* inStore((tx) => {
        tx.cacheAuthDocument(other);
      });
      mailboxDocuments.set(document.id, JSON.stringify(document));
      yield* signer(document.id);

      expect(yield* issuerDocument(document.id)).toEqual(other);
      expect(yield* backfills()).toEqual([]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "before cutover a failed backfill write does not fail authentication",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* failedWrite() {
      const { calls, issuerDocument, mailboxDocuments, signer } = yield* world({
        failBackfill: true,
      });

      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));
      yield* signer(document.id);

      expect(calls.backfill).toEqual([document.id]);
      expect(yield* issuerDocument(document.id)).toBeUndefined();
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "the cutover check is one RPC per 30 s while open, and one RPC for the isolate's life once cut over",
  [
    Arbitrary.schema(
      Schema.Array(AgentName).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(12)
      )
    ),
    Schema.Boolean,
  ],
  ([names, cutover]) =>
    Effect.gen(function* memo() {
      const { calls, signer } = yield* world(cutover ? { views: "names" } : {});

      const lookups = Effect.forEach(
        names,
        (name) => signer(nameDid(didTemplate, name)).pipe(Effect.ignore),
        { discard: true }
      );

      yield* lookups;
      expect(calls.bootstrap).toBe(1);
      yield* TestClock.adjust(BOOTSTRAP_TTL_MILLIS - 1);
      yield* lookups;
      expect(calls.bootstrap).toBe(1);
      yield* TestClock.adjust(1);
      yield* lookups;
      expect(calls.bootstrap).toBe(cutover ? 1 : 2);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "with no Issuer bound the signer path follows the views flag: legacy mailbox lookup when unset, 503 without a wake when set",
  [Arbitrary.schema(AgentName), Schema.Boolean],
  ([name, flagged]) =>
    Effect.gen(function* unboundSigner() {
      const { calls, mailboxDocuments, signer } = yield* world(
        flagged
          ? { issuerBound: false, views: "names" }
          : { issuerBound: false }
      );

      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));

      const outcome = yield* signer(document.id).pipe(Effect.result);

      if (flagged) {
        expect(outcome).toMatchObject({
          failure: { error: "MailboxUnavailable", status: 503 },
        });
        expect(calls.mailbox).toEqual([]);
      } else {
        expect(outcome._tag).toBe("Success");
        expect(calls.mailbox).toEqual([document.id]);
      }
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "after cutover a registered unlisted name resolves and returns its document with exactly one mailbox call",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* unlisted() {
      const { calls, env, resolveName, seedUnlisted } = yield* world({
        views: "names",
      });

      const document = yield* keyed(name);

      yield* seedUnlisted(document);

      const resolved = yield* resolveName(name);

      expect(resolved).toMatchObject({ did: document.id, status: 200 });
      expect(yield* peerDocument(env, requester, document.id)).toEqual(
        document
      );
      expect(calls.cell).toEqual([]);
      expect(calls.mailbox).toEqual([document.id]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "resolveRecipient keeps refusing a retired name with 410 Retired",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* retired() {
      const { inStore, resolveName } = yield* world({ views: "names" });
      const did = nameDid(didTemplate, name);

      yield* inStore((tx) => {
        tx.retire({ by: operator, did, name, retiredAt: 1 });
      });

      expect(yield* resolveName(name)).toEqual({
        error: "Retired",
        status: 410,
      });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "getDirectoryDocuments returns exactly the Issuer's documents to an operator and refuses anyone else with 403",
  [
    Arbitrary.schema(Schema.Array(AgentName).check(Schema.isMaxLength(99))),
    Schema.Boolean,
  ],
  ([names, asOperator]) =>
    Effect.gen(function* directoryRead() {
      const { calls, inStore, route } = yield* world({ views: "names" });

      const dids = [...new Set(names)].map((name) =>
        nameDid(didTemplate, name)
      );

      const seeded = dids.filter((_, index) => index % 2 === 0);

      for (const did of seeded) {
        yield* inStore((tx) => {
          tx.cacheAuthDocument({
            authentication: [`${did}#atproto`],
            id: did,
            keyAgreement: [],
            verificationMethod: [
              {
                controller: did,
                id: `${did}#atproto`,
                publicKeyJwk: { crv: "P-256", kty: "EC", x: "x", y: "y" },
              },
            ],
          });
        });
      }

      const response = yield* route(
        {
          input: { dids: [operator, ...dids] },
          method: "POST",
          nsid: DirectoryDocuments.Method.nsid,
          params: undefined,
        },
        asOperator ? operator : requester
      );

      expect(calls.mailbox).toEqual([]);

      if (!asOperator) {
        expect(response.status).toBe(403);

        return;
      }

      expect(response.status).toBe(200);

      const body = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(DirectoryDocuments.Output)
      )(response.body);

      const expected = yield* inStore((tx) =>
        seeded.flatMap((did) => {
          const found = tx.authDocument(did);

          return found === undefined ? [] : [fingerprint(found)];
        })
      );

      expect(body.documents.map((found) => fingerprint(found))).toEqual(
        expected
      );
    }).pipe(Effect.scoped)
);
