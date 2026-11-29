import { canonical } from "@rat-king/envelope/canonical";
/* oxlint-disable typescript/promise-function-async -- Lazy DO RPC adapters. */
import type { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Effect, Option, Schema } from "effect";

import { base64url, Document, Documents, documentResolver } from "./auth.ts";
import type { Bindings } from "./bindings.ts";
import { bundledDocuments } from "./bundled-documents.ts";
import { failure } from "./failure.ts";
import { issuerInstance } from "./issuer-policy.ts";
import { directoryMode } from "./list-names.ts";

export const didAllowlist = (value: string | undefined) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
    value ?? "[]"
  );

export const documentsJson = (env: Pick<Bindings, "DID_DOCUMENTS">) => {
  const json = env.DID_DOCUMENTS ?? bundledDocuments;

  if (json === undefined) {
    throw failure("MailboxUnavailable", 503);
  }

  return json;
};

export const configuredDocuments = (env: Pick<Bindings, "DID_DOCUMENTS">) =>
  Schema.decodeUnknownSync(Documents)(JSON.parse(documentsJson(env)));

export const lookupPeerDocument = Effect.fn("Directory.lookup")(
  function* lookupPeerDocument(
    input: {
      readonly configured: typeof Documents.Type;
      readonly registered: (
        did: string
      ) => Effect.Effect<string | undefined, XrpcFailure>;
    },
    issuer: string,
    did: string
  ) {
    const { configured } = input;

    if (!issuer.startsWith("did:web:") || !did.startsWith("did:web:")) {
      return yield* Effect.fail(failure("Forbidden", 403));
    }

    const registered = yield* input.registered(did);

    const document =
      registered === undefined
        ? configured.find((candidate) => candidate.id === did)
        : yield* Schema.decodeEffect(Schema.fromJsonString(Document))(
            registered
          ).pipe(Effect.mapError(() => failure("MailboxUnavailable", 503)));

    if (document === undefined || document.id !== did) {
      return yield* Effect.fail(failure("DocumentNotFound", 404));
    }

    const seeded = configured.find((candidate) => candidate.id === did);

    if (
      seeded !== undefined &&
      base64url(canonical(seeded)) !== base64url(canonical(document))
    ) {
      return yield* Effect.fail(failure("DocumentConflict", 409));
    }

    return {
      authentication: document.authentication,
      id: document.id,
      keyAgreement: document.keyAgreement,
      verificationMethod: document.verificationMethod.map((method) => ({
        controller: method.controller,
        id: method.id,
        publicKeyJwk: {
          crv: method.publicKeyJwk.crv,
          kty: method.publicKeyJwk.kty,
          x: method.publicKeyJwk.x,
          y: method.publicKeyJwk.y,
        },
      })),
    };
  }
);

interface DirectoryLookup {
  readonly directoryBootstrap: (configured?: string) => Promise<boolean>;
  readonly directoryDocument: (did: string) => Promise<string | undefined>;
}

const registeredIn = (
  directory: DirectoryLookup,
  did: string,
  status: number
) =>
  Effect.tryPromise({
    catch: () => failure("MailboxUnavailable", 503),
    try: () => directory.directoryDocument(did),
  }).pipe(
    Effect.flatMap((known) =>
      Option.isSome(Option.fromNullishOr(known))
        ? Effect.void
        : Effect.fail(failure("NotRegistered", status))
    )
  );

const requireRegistration = (
  env: Pick<DocumentBindings, "ISSUER" | "NAME_STATE_VIEWS">,
  peer: string
) =>
  Effect.fromNullishOr(env.ISSUER?.getByName(issuerInstance)).pipe(
    Effect.mapError(() => failure("MailboxUnavailable", 503)),
    Effect.flatMap((directory) =>
      Effect.tryPromise({
        catch: () => failure("MailboxUnavailable", 503),
        try: () => directory.directoryBootstrap(env.NAME_STATE_VIEWS),
      }).pipe(
        Effect.flatMap((bootstrap) =>
          bootstrap ? Effect.void : registeredIn(directory, peer, 404)
        )
      )
    )
  );

export const requireSigner = Effect.fn("DidResolver.requireSigner")(
  function* requireSigner(
    env: Pick<DocumentBindings, "ISSUER" | "NAME_STATE_VIEWS">,
    signer: string
  ) {
    const flagged = directoryMode(env.NAME_STATE_VIEWS) !== "bootstrap";
    const directory = env.ISSUER?.getByName(issuerInstance);

    if (directory === undefined) {
      return yield* flagged
        ? Effect.fail(failure("MailboxUnavailable", 503))
        : Effect.void;
    }

    const bootstrap = yield* Effect.tryPromise({
      catch: () => failure("MailboxUnavailable", 503),
      try: () => directory.directoryBootstrap(env.NAME_STATE_VIEWS),
    }).pipe(
      Effect.catchIf(
        () => !flagged,
        () =>
          Effect.logWarning(
            "Signer lookup fell back to the Mailbox: the Issuer cutover check failed before cutover"
          ).pipe(Effect.annotateLogs({ signer }), Effect.as(true))
      )
    );

    return yield* bootstrap
      ? Effect.void
      : registeredIn(directory, signer, 401);
  }
);

export const peerDocument = (
  env: Pick<
    DocumentBindings,
    "DID_DOCUMENTS" | "ISSUER" | "MAILBOX" | "NAME_STATE_VIEWS"
  >,
  issuer: string,
  did: string
) => {
  const configured = configuredDocuments(env);
  const isConfigured = configured.some((candidate) => candidate.id === did);

  return lookupPeerDocument(
    {
      configured,
      registered: (peer) =>
        isConfigured
          ? Effect.succeed(Option.getOrUndefined(Option.none<string>()))
          : requireRegistration(env, peer).pipe(
              Effect.andThen(
                Effect.tryPromise({
                  catch: () => failure("MailboxUnavailable", 503),
                  try: () => env.MAILBOX.getByName(peer).registeredDocument(),
                })
              )
            ),
    },
    issuer,
    did
  );
};

interface DocumentBindings extends Pick<
  Bindings,
  "DID_DOCUMENTS" | "NAME_STATE_VIEWS"
> {
  readonly MAILBOX: {
    readonly getByName: (did: string) => {
      readonly registeredDocument: () => Promise<string | undefined>;
    };
  };
  readonly ISSUER?: {
    readonly getByName: (name: string) => DirectoryLookup;
  };
}

export const documentsLayer = (
  env: DocumentBindings,
  directoryOnly = false
) => {
  const documents = configuredDocuments(env);

  return documentResolver(
    Effect.fn("DidResolver.lookup")(function* lookup(did) {
      if (!did.startsWith("did:web:")) {
        return yield* Effect.fail(failure("Forbidden", 403));
      }

      const configured = documents.find((candidate) => candidate.id === did);

      if (configured !== undefined) {
        return configured;
      }

      if (!directoryOnly) {
        yield* requireSigner(env, did);
      }

      const registered = yield* Effect.tryPromise({
        catch: () => failure("MailboxUnavailable", 503),
        try: () =>
          directoryOnly
            ? Promise.resolve(
                env.ISSUER?.getByName(issuerInstance).directoryDocument(did)
              )
            : env.MAILBOX.getByName(did).registeredDocument(),
      });

      return registered === undefined
        ? undefined
        : yield* Schema.decodeEffect(Schema.fromJsonString(Document))(
            registered
          ).pipe(Effect.mapError(() => failure("AuthRequired", 401)));
    })
  );
};

export const directoryDocuments = Effect.fn("Worker.directoryDocuments")(
  function* directoryDocuments(env: DocumentBindings) {
    const issuer = env.ISSUER;

    if (issuer === undefined) {
      return documentsLayer(env, true);
    }

    const bootstrap = yield* Effect.tryPromise({
      catch: () => failure("MailboxUnavailable", 503),
      try: () =>
        issuer
          .getByName(issuerInstance)
          .directoryBootstrap(env.NAME_STATE_VIEWS),
    });

    return documentsLayer(env, !bootstrap);
  }
);
