/* oxlint-disable typescript/promise-function-async -- Fake DO RPC adapters return the Effect runtime promise directly. */
import { it } from "@effect/vitest";
import * as ResolveRecipient from "@rat-king/lexicon/identity.resolveRecipient";
import { Arbitrary, Effect, Layer, Option, Schema } from "effect";
import { expect } from "vitest";

import { Caller } from "../src/caller.ts";
import { checkRecipientRegistration, peerDocument } from "../src/documents.ts";
import { errorResponse } from "../src/failure.ts";
import { AgentName, fingerprint, nameDid } from "../src/issuer-policy.ts";
import type { PublicDocument } from "../src/issuer-policy.ts";
import { IssuerStore, issuerStore } from "../src/issuer-store.ts";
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

const host = "did:web:host.example.invalid";

const publicDocument = (did: string): PublicDocument => ({
  authentication: [`${did}#atproto`],
  id: did,
  keyAgreement: [`${did}#encryption`],
  verificationMethod: [
    {
      controller: did,
      id: `${did}#atproto`,
      publicKeyJwk: { crv: "P-256", kty: "EC", x: "x", y: "y" },
    },
  ],
});

const world = Effect.fn("Test.peerWorld")(function* peerWorld(options: {
  readonly views?: string;
  readonly configured?: readonly PublicDocument[];
  readonly issuerBound?: boolean;
  readonly failIssuer?: boolean;
}) {
  const db = yield* testStoreFor(host);
  const store = issuerStore(db.sql);
  const context = yield* Effect.context();
  // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests -- The adapters under test speak Promise DO RPC.
  const run = Effect.runPromiseWith(context);

  const calls = {
    bootstrap: new Array<string | undefined>(),
    issuer: new Array<string>(),
    mailbox: new Array<string>(),
  };

  const mailboxDocuments = new Map<string, string>();

  const issuer = {
    getByName: () => ({
      directoryBootstrap: (flags?: string) => {
        calls.bootstrap.push(flags);

        return run(
          IssuerStore.use((index) =>
            index.transaction((tx) =>
              tx.directoryBootstrap(directoryMode(flags))
            )
          ).pipe(Effect.provide(store))
        );
      },
      directoryDocument: (did: string) => {
        calls.issuer.push(did);

        return options.failIssuer === true
          ? Promise.reject(new Error("issuer down"))
          : run(
              IssuerStore.use((index) =>
                index.transaction((tx) => {
                  const found = tx.authDocument(did);

                  return found === undefined
                    ? undefined
                    : JSON.stringify(found);
                })
              ).pipe(Effect.provide(store))
            );
      },
    }),
  };

  const base = {
    DID_DOCUMENTS: JSON.stringify(options.configured ?? []),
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

  const bind = (name: string) =>
    Effect.gen(function* bindName() {
      const did = nameDid(didTemplate, name);
      const document = publicDocument(did);

      yield* IssuerStore.use((index) =>
        index.transaction((tx) => {
          tx.bind(
            name,
            { did, fingerprint: fingerprint(document), host },
            document
          );
        })
      ).pipe(Effect.provide(store));
      mailboxDocuments.set(did, JSON.stringify(document));

      return document;
    });

  const resolveDid = (name: string) =>
    issuerRoute({
      input: undefined,
      method: "GET",
      nsid: ResolveRecipient.Method.nsid,
      params: { name },
    }).pipe(
      Effect.provide(
        issuerHandlers({
          config: Option.some({ didTemplate, reserved: [] }),
          operators: [],
          staticDids: new Set(),
        }).pipe(
          Layer.provide(store),
          Layer.provide(Layer.mock(DocumentRegistry, {})),
          Layer.provide(Layer.mock(NamedCell, {})),
          Layer.provide(Layer.succeed(Caller, { did: requester }))
        )
      ),
      Effect.map(
        (response) =>
          Schema.decodeUnknownSync(
            Schema.fromJsonString(
              Schema.Struct({ did: Schema.optional(Schema.String) })
            )
          )(response.body).did
      )
    );

  return { bind, calls, env, mailboxDocuments, resolveDid };
});

it.effect.prop(
  "an unregistered name's template DID from resolveRecipient answers 404 NotRegistered with one issuer lookup and no mailbox wake",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* unregistered() {
      const { calls, env, resolveDid } = yield* world({ views: "names" });
      const did = yield* resolveDid(name);

      expect(did).toBe(nameDid(didTemplate, name));

      const refusal = yield* peerDocument(env, requester, did ?? "").pipe(
        Effect.flip
      );

      expect(refusal.error).toBe("NotRegistered");
      expect(refusal.status).toBe(404);
      expect(calls.issuer).toEqual([did]);
      expect(calls.mailbox).toEqual([]);

      const response = errorResponse(refusal);

      expect(response.status).toBe(404);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        error: "NotRegistered",
      });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a registered name's DID hits the real store, wakes its mailbox once and returns its document",
  [Arbitrary.schema(AgentName)],
  ([name]) =>
    Effect.gen(function* registered() {
      const { bind, calls, env, resolveDid } = yield* world({ views: "names" });
      const document = yield* bind(name);

      expect(yield* resolveDid(name)).toBe(document.id);

      const result = yield* peerDocument(env, requester, document.id);

      expect(result).toEqual(document);
      expect(calls.issuer).toEqual([document.id]);
      expect(calls.mailbox).toEqual([document.id]);
    }).pipe(Effect.scoped)
);

it.effect("a configured DID touches neither the issuer nor a mailbox", () =>
  Effect.gen(function* configured() {
    const document = publicDocument("did:web:static.example.invalid");

    const { calls, env } = yield* world({
      configured: [document],
      views: "names",
    });

    expect(yield* peerDocument(env, requester, document.id)).toEqual(document);
    expect(calls.issuer).toEqual([]);
    expect(calls.mailbox).toEqual([]);
  }).pipe(Effect.scoped)
);

it.effect("an unbound ISSUER fails closed with 503 and wakes no mailbox", () =>
  Effect.gen(function* unbound() {
    const { calls, env } = yield* world({ issuerBound: false });

    const refusal = yield* peerDocument(
      env,
      requester,
      "did:web:ghost.pi.example.invalid"
    ).pipe(Effect.flip);

    expect(refusal.error).toBe("MailboxUnavailable");
    expect(refusal.status).toBe(503);
    expect(calls.mailbox).toEqual([]);
  }).pipe(Effect.scoped)
);

it.effect(
  "a failed issuer lookup fails closed with 503 and wakes no mailbox",
  () =>
    Effect.gen(function* closed() {
      const { calls, env } = yield* world({
        failIssuer: true,
        views: "names",
      });

      const refusal = yield* peerDocument(
        env,
        requester,
        "did:web:ghost.pi.example.invalid"
      ).pipe(Effect.flip);

      expect(refusal.error).toBe("MailboxUnavailable");
      expect(refusal.status).toBe(503);
      expect(calls.issuer).toHaveLength(1);
      expect(calls.mailbox).toEqual([]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "recipient checks cache only positive bindings, fail open on issuer errors, and never touch the recipient mailbox",
  [
    Arbitrary.schema(AgentName),
    Arbitrary.schema(
      Schema.Literals(["registered", "missing", "unbound", "unavailable"])
    ),
  ],
  ([name, mode]) =>
    Effect.gen(function* open() {
      const did = nameDid(didTemplate, name);

      const { bind, calls, env } = yield* world({
        failIssuer: mode === "unavailable",
        issuerBound: mode !== "unbound",
        views: "names",
      });

      if (mode === "registered") {
        yield* bind(name);
      }

      if (mode === "missing") {
        const error = yield* checkRecipientRegistration(env, did).pipe(
          Effect.flip
        );

        expect(error).toMatchObject({ error: "NotRegistered", status: 404 });
        expect(calls.mailbox).toEqual([]);

        yield* bind(name);
      }

      yield* checkRecipientRegistration(env, did);
      yield* checkRecipientRegistration(env, did);

      expect(calls.issuer).toHaveLength(
        { missing: 2, registered: 1, unavailable: 2, unbound: 0 }[mode]
      );
      expect(calls.issuer.every((peer) => peer === did)).toBe(true);
      expect(calls.mailbox).toEqual([]);
    }).pipe(Effect.scoped)
);

it.effect(
  "before directory cutover a Mailbox-only DID still resolves through its mailbox and the issuer is not asked for it",
  () =>
    Effect.gen(function* bootstrapping() {
      const { calls, env, mailboxDocuments } = yield* world({});
      const document = publicDocument("did:web:phone.example.invalid");

      mailboxDocuments.set(document.id, JSON.stringify(document));

      expect(yield* peerDocument(env, requester, document.id)).toEqual(
        document
      );
      expect(calls.issuer).toEqual([]);
      expect(calls.mailbox).toEqual([document.id]);
    }).pipe(Effect.scoped)
);
