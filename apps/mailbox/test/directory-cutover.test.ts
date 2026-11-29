/* oxlint-disable typescript/promise-function-async -- Fake DO RPC adapters return the Effect runtime promise directly. */
import { it } from "@effect/vitest";
import * as DirectoryDocuments from "@rat-king/lexicon/admin.getDirectoryDocuments";
import * as ResolveRecipient from "@rat-king/lexicon/identity.resolveRecipient";
import { DidResolver } from "@rat-king/mailbox-client";
import { Arbitrary, Effect, Layer, Option, Schema } from "effect";
import { expect } from "vitest";

import {
  document as publicDocumentOf,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { Caller } from "../src/caller.ts";
import { documentsLayer, peerDocument } from "../src/documents.ts";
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
  readonly marker?: boolean;
}) {
  const db = yield* testStoreFor(host);
  const store = issuerStore(db.sql);
  const context = yield* Effect.context();
  // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- The adapters under test speak Promise DO RPC.
  const run = Effect.runPromiseWith(context);

  const calls = {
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
      directoryBootstrap: (flags?: string) =>
        options.failBootstrap === true
          ? Promise.reject(new Error("issuer down"))
          : run(inStore((tx) => tx.directoryBootstrap(directoryMode(flags)))),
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

  return {
    calls,
    env,
    inStore,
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
  "after cutover, by flag or durable marker, an unregistered bearer-token signer is refused 401 NotRegistered after one issuer lookup and no mailbox wake",
  [Arbitrary.schema(AgentName), Schema.Literals(["flag", "marker"])],
  ([name, cutover]) =>
    Effect.gen(function* unregisteredSigner() {
      const { calls, signer } = yield* world(
        cutover === "flag" ? { views: "names" } : { marker: true }
      );

      const did = nameDid(didTemplate, name);
      const refusal = yield* signer(did).pipe(Effect.flip);

      expect(refusal.error).toBe("NotRegistered");
      expect(refusal.status).toBe(401);
      expect(calls.issuer).toEqual([did]);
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
      expect(calls.mailbox).toEqual([document.id]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "before cutover an unregistered signer still goes to its mailbox and the issuer is never asked for its document",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* bootstrapSigner() {
      const { calls, mailboxDocuments, signer } = yield* world({});
      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));
      yield* signer(document.id);

      expect(calls.issuer).toEqual([]);
      expect(calls.mailbox).toEqual([document.id]);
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
      expect([...calls.cell, ...calls.mailbox]).toEqual([document.id]);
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
