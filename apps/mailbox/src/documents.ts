import { canonical } from "@rat-king/envelope/canonical";
/* oxlint-disable typescript/promise-function-async -- Lazy DO RPC adapters. */
import type { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Clock, Effect, Option, Schema } from "effect";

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

interface SignerDirectory extends DirectoryLookup {
  readonly backfillDirectoryDocument: (json: string) => Promise<string>;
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

export const BOOTSTRAP_TTL_MILLIS = 30_000;

interface CutoverView {
  readonly cutover: boolean;
  readonly freshUntil: number;
}

type IssuerNamespace = NonNullable<DocumentBindings["ISSUER"]>;

const cutoverViews = new WeakMap<IssuerNamespace, Map<string, CutoverView>>();

const backfilledSigners = new WeakMap<IssuerNamespace, Set<string>>();

const cachedBootstrap = Effect.fn("DidResolver.cachedBootstrap")(
  function* cachedBootstrap(
    namespace: IssuerNamespace,
    directory: DirectoryLookup,
    configured: string | undefined
  ) {
    const now = yield* Clock.currentTimeMillis;
    const views = cutoverViews.get(namespace) ?? new Map<string, CutoverView>();
    const key = JSON.stringify(configured ?? null);
    const cached = views.get(key);

    cutoverViews.set(namespace, views);

    if (cached !== undefined && (cached.cutover || now < cached.freshUntil)) {
      return !cached.cutover;
    }

    const bootstrap = yield* Effect.tryPromise({
      catch: () => failure("MailboxUnavailable", 503),
      try: () => directory.directoryBootstrap(configured),
    });

    views.set(key, {
      cutover: !bootstrap,
      freshUntil: now + BOOTSTRAP_TTL_MILLIS,
    });

    return bootstrap;
  }
);

type SignerGate = "backfill" | "legacy" | "registered";

const signerGate = Effect.fn("DidResolver.signerGate")(function* signerGate(
  env: Pick<DocumentBindings, "ISSUER" | "NAME_STATE_VIEWS">,
  signer: string
) {
  const flagged = directoryMode(env.NAME_STATE_VIEWS) !== "bootstrap";
  const namespace = env.ISSUER;

  if (namespace === undefined) {
    return yield* flagged
      ? Effect.fail(failure("MailboxUnavailable", 503))
      : Effect.succeed<SignerGate>("legacy");
  }

  const directory = namespace.getByName(issuerInstance);

  const bootstrap = yield* cachedBootstrap(
    namespace,
    directory,
    env.NAME_STATE_VIEWS
  ).pipe(
    Effect.map((open): SignerGate => (open ? "backfill" : "registered")),
    Effect.catchIf(
      () => !flagged,
      () =>
        Effect.logWarning(
          "Signer lookup fell back to the Mailbox: the Issuer cutover check failed before cutover"
        ).pipe(Effect.annotateLogs({ signer }), Effect.as<SignerGate>("legacy"))
    )
  );

  return yield* bootstrap === "registered"
    ? registeredIn(directory, signer, 401).pipe(Effect.as(bootstrap))
    : Effect.succeed(bootstrap);
});

const backfillSigner = (
  env: Pick<DocumentBindings, "ISSUER">,
  document: typeof Document.Type
) => {
  const namespace = env.ISSUER;

  if (namespace === undefined) {
    return Effect.void;
  }

  const seen = backfilledSigners.get(namespace) ?? new Set<string>();

  backfilledSigners.set(namespace, seen);

  if (seen.has(document.id)) {
    return Effect.void;
  }

  return Effect.tryPromise(() =>
    namespace
      .getByName(issuerInstance)
      .backfillDirectoryDocument(JSON.stringify(document))
  ).pipe(
    Effect.tap(() => Effect.sync(() => seen.add(document.id))),
    Effect.flatMap((outcome) =>
      outcome === "conflict"
        ? Effect.logWarning(
            "Directory backfill refused: the Issuer holds a different document for this signer"
          )
        : Effect.void
    ),
    Effect.tapError(() =>
      Effect.logWarning("Directory backfill failed; authentication continues")
    ),
    Effect.ignore,
    Effect.annotateLogs({ did: document.id })
  );
};

const requireRegistration = (
  env: Pick<PeerBindings, "ISSUER" | "NAME_STATE_VIEWS">,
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

export const peerDocument = (
  env: PeerBindings,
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

interface PeerBindings extends Pick<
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

interface DocumentBindings extends Omit<PeerBindings, "ISSUER"> {
  readonly ISSUER?: {
    readonly getByName: (name: string) => SignerDirectory;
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

      const gate = directoryOnly ? undefined : yield* signerGate(env, did);

      const registered = yield* Effect.tryPromise({
        catch: () => failure("MailboxUnavailable", 503),
        try: () =>
          directoryOnly
            ? Promise.resolve(
                env.ISSUER?.getByName(issuerInstance).directoryDocument(did)
              )
            : env.MAILBOX.getByName(did).registeredDocument(),
      });

      if (registered === undefined) {
        return registered;
      }

      const document = yield* Schema.decodeEffect(
        Schema.fromJsonString(Document)
      )(registered).pipe(Effect.mapError(() => failure("AuthRequired", 401)));

      if (gate === "backfill") {
        yield* backfillSigner(env, document);
      }

      return document;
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
