/* oxlint-disable typescript/promise-function-async -- Fake DO RPC adapters return the Effect runtime promise directly. */
import { it } from "@effect/vitest";
import * as DirectoryDocuments from "@rat-king/lexicon/admin.getDirectoryDocuments";
import * as DocumentBackfills from "@rat-king/lexicon/admin.listDocumentBackfills";
import * as ResolveRecipient from "@rat-king/lexicon/identity.resolveRecipient";
import { DidResolver } from "@rat-king/mailbox-client";
import {
  Arbitrary,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Schema,
} from "effect";
import { CurrentLogAnnotations } from "effect/References";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { canonicalJson } from "../../../packages/mailbox-client/src/owner-queue.ts";
import {
  document as publicDocumentOf,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { Caller } from "../src/caller.ts";
import {
  backfillDocumentJson,
  seedFromMailbox,
} from "../src/directory-backfill.ts";
import {
  BOOTSTRAP_TTL_MILLIS,
  boundedMemo,
  ISSUER_CALL_TIMEOUT_MILLIS,
  SIGNER_CACHE_TTL_MILLIS,
  SIGNER_MEMO_CAP,
  signerMemoEntries,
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
import { applySeedBatch } from "../src/name-state-seed.ts";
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

const never = <A>() => Promise.race<A>([]);

const world = Effect.fn("Test.cutoverWorld")(function* cutoverWorld(options: {
  readonly views?: string;
  readonly issuerBound?: boolean;
  readonly failBootstrap?: boolean;
  readonly failBackfill?: boolean;
  readonly hang?: "bootstrap" | "document" | "backfill";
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
      backfillDirectoryDocument: (
        json: string,
        write: boolean,
        did: string
      ) => {
        calls.backfill.push(did);

        if (options.hang === "backfill") {
          return never<string>();
        }

        return options.failBackfill === true
          ? Promise.reject(new Error("issuer write failed"))
          : run(
              backfillDocumentJson(json, write, did).pipe(Effect.provide(store))
            );
      },
      directoryBootstrap: (flags?: string) => {
        calls.bootstrap += 1;

        if (options.hang === "bootstrap") {
          return never<boolean>();
        }

        return options.failBootstrap === true
          ? Promise.reject(new Error("issuer down"))
          : run(inStore((tx) => tx.directoryBootstrap(directoryMode(flags))));
      },
      directoryDocument: (did: string) => {
        calls.issuer.push(did);

        if (options.hang === "document") {
          return never<string | undefined>();
        }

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

  const storedDocument = (did: string) =>
    Effect.sync(() =>
      [
        ...db.sql.exec(
          "SELECT document FROM issuer_documents WHERE did=?",
          did
        ),
      ].map((row) =>
        Schema.decodeUnknownSync(Schema.Struct({ document: Schema.String }))(
          row
        )
      )
    );

  const recover = (dids: readonly string[], dryRun: boolean) =>
    seedFromMailbox(
      { dids, dryRun },
      {
        backfill: (json, write, did) =>
          backfillDocumentJson(json, write, did).pipe(Effect.provide(store)),
        registered: (did) =>
          Effect.sync(() => {
            calls.mailbox.push(did);

            return mailboxDocuments.get(did);
          }),
      }
    );

  const backfills = () =>
    inStore((tx) => tx.documentBackfills("", 100).map(({ did }) => did));

  return {
    backfills,
    calls,
    env,
    inStore,
    issuer,
    issuerDocument,
    mailboxDocuments,
    recover,
    resolveName,
    route,
    seedUnlisted,
    signer,
    store,
    storedDocument,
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

const withExtras = (document: PublicDocument) => ({
  ...document,
  alsoKnownAs: [`at://${document.id.slice("did:web:".length)}`],
  service: [
    {
      id: "#mailbox",
      serviceEndpoint: "https://mailbox.example.invalid",
      type: "RatKingMailbox",
    },
  ],
});

it.effect.prop(
  "before cutover a never-answering Issuer cutover check times out and the signer authenticates through its mailbox within the bound",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* hungBefore() {
      const { calls, mailboxDocuments, signer } = yield* world({
        hang: "bootstrap",
      });

      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));

      const fiber = yield* signer(document.id).pipe(Effect.forkScoped);

      yield* TestClock.adjust(ISSUER_CALL_TIMEOUT_MILLIS);

      const exit = yield* Fiber.await(fiber).pipe(Effect.timeoutOption(0));

      expect(exit.pipe(Option.map((done) => done._tag))).toEqual(
        Option.some("Success")
      );
      expect(calls.mailbox).toEqual([document.id]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "after cutover a never-answering Issuer refuses 503 within the bound and wakes no mailbox",
  [Arbitrary.schema(AgentName), Schema.Literals(["bootstrap", "document"])],
  ([name, hang]) =>
    Effect.gen(function* hungAfter() {
      const { calls, mailboxDocuments, signer } = yield* world({
        hang,
        views: "names",
      });

      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));

      const fiber = yield* signer(document.id).pipe(
        Effect.flip,
        Effect.forkScoped
      );

      yield* TestClock.adjust(ISSUER_CALL_TIMEOUT_MILLIS);

      const refusal = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(0));

      expect(
        refusal.pipe(Option.map(({ error, status }) => ({ error, status })))
      ).toEqual(Option.some({ error: "MailboxUnavailable", status: 503 }));
      expect(calls.mailbox).toEqual([]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a failing or hanging backfill is retried once per 30 s, never fails authentication, and a hang adds at most the call bound",
  [
    Arbitrary.schema(AgentName),
    Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 1 })),
    Schema.Literals(["fail", "hang"]),
  ],
  ([name, lookups, fault]) =>
    Effect.gen(function* failedMemo() {
      const { calls, mailboxDocuments, signer } = yield* world(
        fault === "fail" ? { failBackfill: true } : { hang: "backfill" }
      );

      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));

      const authenticate = Effect.gen(function* once() {
        const fiber = yield* signer(document.id).pipe(Effect.forkScoped);

        yield* TestClock.adjust(ISSUER_CALL_TIMEOUT_MILLIS);

        return yield* Fiber.await(fiber).pipe(Effect.timeoutOption(0));
      });

      for (let lookup = 0; lookup < lookups; lookup += 1) {
        expect(
          (yield* authenticate).pipe(Option.map((done) => done._tag))
        ).toEqual(Option.some("Success"));
      }

      expect(calls.backfill).toEqual([document.id]);
      yield* TestClock.adjust(BOOTSTRAP_TTL_MILLIS);
      yield* authenticate;
      expect(calls.backfill).toEqual([document.id, document.id]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "concurrent cold lookups make at most one cutover check and one backfill each, the next lookup makes none, and the shared memo holds only numbers",
  [
    Arbitrary.schema(AgentName),
    Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 2 })),
  ],
  ([name, concurrent]) =>
    Effect.gen(function* coldLookups() {
      const { calls, issuer, mailboxDocuments, signer } = yield* world({});
      const document = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));

      yield* Effect.forEach(
        Array.from({ length: concurrent }, () => document.id),
        signer,
        { concurrency: "unbounded", discard: true }
      );

      expect(calls.bootstrap).toBeLessThanOrEqual(concurrent);
      expect(calls.backfill.length).toBeLessThanOrEqual(concurrent);

      const before = {
        backfill: calls.backfill.length,
        bootstrap: calls.bootstrap,
      };

      yield* signer(document.id);

      expect({
        backfill: calls.backfill.length,
        bootstrap: calls.bootstrap,
      }).toEqual(before);
      expect(
        Object.values(signerMemoEntries(issuer)).every((entries) =>
          entries.every(([, value]) => Schema.is(Schema.Number)(value))
        )
      ).toBe(true);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "before cutover a backfill skips a DID whose name is in the Issuer retired index, counts it, and still authenticates",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* retiredSkip() {
      const { backfills, inStore, issuerDocument, mailboxDocuments, signer } =
        yield* world({});

      const document = yield* keyed(name);

      yield* inStore((tx) => {
        tx.retire({ by: operator, did: document.id, name, retiredAt: 1 });
      });
      mailboxDocuments.set(document.id, JSON.stringify(document));
      yield* signer(document.id);

      expect(yield* issuerDocument(document.id)).toBeUndefined();
      expect(yield* backfills()).toEqual([]);
      expect(yield* inStore((tx) => tx.documentBackfillSkips())).toEqual([
        { count: 1, reason: "retired" },
      ]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "after cutover each unregistered signer is logged once per isolate under 'Directory unregistered signer' with its DID only",
  [
    Arbitrary.schema(
      Schema.Array(AgentName).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(6)
      )
    ),
  ],
  ([names]) =>
    Effect.gen(function* unregisteredLog() {
      const { signer } = yield* world({ views: "names" });
      const logged: { message: string; fields: unknown }[] = [];

      const capture = Logger.make(({ fiber, message }) => {
        const text = [message].flat().join(" ");

        if (text === "Directory unregistered signer") {
          logged.push({
            fields: fiber.getRef(CurrentLogAnnotations),
            message: text,
          });
        }
      });

      for (const name of [...names, ...names]) {
        yield* signer(nameDid(didTemplate, name)).pipe(
          Effect.ignore,
          Effect.provide(Logger.layer([capture]))
        );
      }

      expect(logged.map(({ fields }) => fields)).toEqual(
        [...new Set(names)].map((name) => ({ did: nameDid(didTemplate, name) }))
      );
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "seed-from-mailbox recovers a Mailbox-only signer refused after cutover, never overwrites a conflict, and a dry run writes nothing",
  [Arbitrary.schema(AgentName), Schema.Literals(["absent", "conflict", "dry"])],
  ([name, start]) =>
    Effect.gen(function* recovery() {
      const { inStore, issuerDocument, mailboxDocuments, recover, signer } =
        yield* world({ views: "names" });

      const document = yield* keyed(name);
      const other = yield* keyed(name);

      mailboxDocuments.set(document.id, JSON.stringify(document));

      if (start === "conflict") {
        yield* inStore((tx) => {
          tx.cacheAuthDocument(other);
        });
      }

      if (start !== "conflict") {
        expect((yield* signer(document.id).pipe(Effect.flip)).error).toBe(
          "NotRegistered"
        );
      }

      expect(yield* recover([document.id], start === "dry")).toEqual([
        {
          did: document.id,
          outcome: start === "conflict" ? "conflict" : "seeded",
        },
      ]);

      if (start === "absent") {
        expect(yield* signer(document.id)).toBeDefined();
      } else {
        expect(yield* issuerDocument(document.id)).toEqual(
          start === "conflict" ? other : undefined
        );
      }
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "seed-from-mailbox reports a DID whose Mailbox has no document without writing",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* missing() {
      const { issuerDocument, recover } = yield* world({ views: "names" });
      const did = nameDid(didTemplate, name);

      expect(yield* recover([did], false)).toEqual([
        { did, outcome: "noMailboxDocument" },
      ]);
      expect(yield* issuerDocument(did)).toBeUndefined();
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a document with service and alsoKnownAs is stored canonical-equal through backfill, seedNameState and seed-from-mailbox",
  [
    Arbitrary.schema(AgentName),
    Schema.Literals(["backfill", "seed", "recover"]),
  ],
  ([name, path]) =>
    Effect.gen(function* preserved() {
      const { mailboxDocuments, recover, signer, store, storedDocument } =
        yield* world(path === "recover" ? { views: "names" } : {});

      const document = withExtras(yield* keyed(name));

      mailboxDocuments.set(document.id, JSON.stringify(document));

      if (path === "backfill") {
        yield* signer(document.id);
      } else if (path === "recover") {
        yield* recover([document.id], false);
      } else {
        expect(
          (yield* applySeedBatch(JSON.stringify({ rows: [{ document }] })).pipe(
            Effect.provide(store)
          )).status
        ).toBe(200);
      }

      expect(
        (yield* storedDocument(document.id)).map((row) =>
          canonicalJson(
            Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(
              row.document
            )
          )
        )
      ).toEqual([canonicalJson(document)]);
    }).pipe(Effect.scoped)
);

const tainted = (document: PublicDocument) => ({
  ...document,
  privateKeyMultibase: "zprivate",
});

it.effect.prop(
  "before cutover a Mailbox document naming another DID or carrying a private key is not written, is counted as skipped with its reason, and the signer still authenticates",
  [
    Arbitrary.schema(AgentName),
    Schema.Literals(["id-mismatch", "private-key"]),
  ],
  ([name, reason]) =>
    Effect.gen(function* invalidSkip() {
      const { backfills, inStore, issuerDocument, mailboxDocuments, signer } =
        yield* world({});

      const document = yield* keyed(name);
      const other = yield* keyed(`${name}x`);

      mailboxDocuments.set(
        document.id,
        JSON.stringify(
          reason === "id-mismatch"
            ? { ...other, authentication: document.authentication }
            : tainted(document)
        )
      );

      yield* signer(document.id).pipe(Effect.ignore);

      expect(yield* issuerDocument(document.id)).toBeUndefined();
      expect(yield* issuerDocument(other.id)).toBeUndefined();
      expect(yield* backfills()).toEqual([]);
      expect(yield* inStore((tx) => tx.documentBackfillSkips())).toEqual([
        { count: 1, reason },
      ]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "after cutover a registered signer's repeated auths inside the positive TTL make one Issuer call, and the next after the TTL makes one more",
  [
    Arbitrary.schema(AgentName),
    Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 1 })),
  ],
  ([name, repeats]) =>
    Effect.gen(function* positiveCache() {
      const { calls, seedUnlisted, signer } = yield* world({ views: "names" });
      const document = yield* keyed(name);

      yield* seedUnlisted(document);

      for (let auth = 0; auth <= repeats; auth += 1) {
        yield* signer(document.id);
      }

      expect(calls.issuer).toEqual([document.id]);
      yield* TestClock.adjust(SIGNER_CACHE_TTL_MILLIS);
      yield* signer(document.id);
      expect(calls.issuer).toEqual([document.id, document.id]);
    }).pipe(Effect.scoped)
);

it.prop(
  "a bounded memo never holds more than its cap and keeps the most recently set keys",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 16, minimum: 1 })),
    Schema.Array(
      Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 0 }))
    ).check(Schema.isMaxLength(200)),
  ],
  ([cap, keys]) => {
    const memo = boundedMemo(cap);
    let recent: readonly string[] = [];

    for (const [at, key] of keys.entries()) {
      memo.set(`k${key}`, at);
      recent = [...recent.filter((kept) => kept !== `k${key}`), `k${key}`];

      expect(memo.entries().length).toBeLessThanOrEqual(cap);
      expect(memo.entries().map(([kept]) => kept)).toEqual(recent.slice(-cap));
    }
  }
);

it.effect.prop(
  "after cutover a flood of random unregistered iss values never grows the signer memo past its cap",
  [Schema.Int.check(Schema.isBetween({ maximum: 64, minimum: 1 }))],
  ([extra]) =>
    Effect.gen(function* flood() {
      const { env, issuer } = yield* world({ views: "names" });

      yield* Effect.forEach(
        Array.from(
          { length: SIGNER_MEMO_CAP + extra },
          (_unused, item) => `did:web:flood${item}.example.invalid`
        ),
        (did) =>
          DidResolver.use((resolver) =>
            resolver.resolve(did, `${did}#atproto`, "authentication")
          ).pipe(Effect.ignore),
        { discard: true }
      ).pipe(
        Effect.provide(Layer.merge(documentsLayer(env), Logger.layer([])))
      );

      const memo = signerMemoEntries(issuer);

      expect(memo.unregistered.length).toBe(SIGNER_MEMO_CAP);
      expect(memo.unregistered.at(-1)?.[0]).toBe(
        `did:web:flood${SIGNER_MEMO_CAP + extra - 1}.example.invalid`
      );
    }).pipe(Effect.scoped),
  { arbitrary: { maxShrinks: 0, runs: 2 }, timeout: 120_000 }
);
