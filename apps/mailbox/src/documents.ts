import { canonical } from "@rat-king/envelope/canonical";
/* oxlint-disable typescript/promise-function-async -- Lazy DO RPC adapters. */
import type { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Clock, Duration, Effect, Option, Schema } from "effect";

import { base64url, Document, Documents, documentResolver } from "./auth.ts";
import type { Bindings } from "./bindings.ts";
import { bundledDocuments } from "./bundled-documents.ts";
import { failure } from "./failure.ts";
import { issuerInstance } from "./issuer-policy.ts";
import { directoryMode } from "./list-names.ts";
import { recordCandidateReach } from "./peer-lookup-dispatch.ts";
import type {
  LookupDispatchObservation,
  LookupDocumentMailbox,
  LookupReach,
} from "./peer-lookup-dispatch.ts";
import type { LookupTrace } from "./peer-lookup-evidence.ts";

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
  readonly observeSignerBackfill?: (
    json: string,
    did: string,
    candidate: string
  ) => Promise<{
    readonly outcome: string;
    readonly reach: LookupReach;
  }>;
  readonly backfillDirectoryDocument: (
    json: string,
    write: boolean,
    did: string
  ) => Promise<string>;
}

export const BOOTSTRAP_TTL_MILLIS = 30_000;

export const ISSUER_CALL_TIMEOUT_MILLIS = 2000;

export const SIGNER_CACHE_TTL_MILLIS = 60_000;

export const SIGNER_MEMO_CAP = 10_000;

export const boundedMemo = (cap: number) => {
  const entries = new Map<string, number>();

  return {
    entries: (): readonly (readonly [string, number])[] => [...entries],
    get: (key: string) => entries.get(key),
    set: (key: string, value: number) => {
      entries.delete(key);
      entries.set(key, value);

      for (const oldest of entries.keys()) {
        if (entries.size <= cap) {
          break;
        }

        entries.delete(oldest);
      }
    },
  };
};

export type BoundedMemo = ReturnType<typeof boundedMemo>;

interface SignerMemo {
  readonly backfillRetryAt: BoundedMemo;
  readonly registered: BoundedMemo;
  readonly unregistered: BoundedMemo;
  readonly views: BoundedMemo;
}

type IssuerNamespace = NonNullable<PeerBindings["ISSUER"]>;

const signerMemos = new WeakMap<IssuerNamespace, SignerMemo>();

const memoOf = (namespace: IssuerNamespace) => {
  const existing = signerMemos.get(namespace);

  if (existing !== undefined) {
    return existing;
  }

  const memo: SignerMemo = {
    backfillRetryAt: boundedMemo(SIGNER_MEMO_CAP),
    registered: boundedMemo(SIGNER_MEMO_CAP),
    unregistered: boundedMemo(SIGNER_MEMO_CAP),
    views: boundedMemo(SIGNER_MEMO_CAP),
  };

  signerMemos.set(namespace, memo);

  return memo;
};

export const signerMemoEntries = (namespace: IssuerNamespace) => {
  const memo = memoOf(namespace);

  return {
    backfillRetryAt: memo.backfillRetryAt.entries(),
    registered: memo.registered.entries(),
    unregistered: memo.unregistered.entries(),
    views: memo.views.entries(),
  };
};

const issuerCall = <A>(call: () => Promise<A>) =>
  Effect.tryPromise({
    catch: () => failure("MailboxUnavailable", 503),
    try: call,
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(ISSUER_CALL_TIMEOUT_MILLIS),
      orElse: () => Effect.fail(failure("MailboxUnavailable", 503)),
    })
  );

const cachedBootstrap = Effect.fn("DidResolver.cachedBootstrap")(
  function* cachedBootstrap(
    memo: SignerMemo,
    directory: DirectoryLookup,
    configured: string | undefined,
    trace?: LookupTrace
  ) {
    const now = yield* Clock.currentTimeMillis;
    const key = JSON.stringify(configured ?? null);
    const freshUntil = memo.views.get(key);

    if (freshUntil !== undefined && now < freshUntil) {
      if (trace !== undefined) {
        trace.bootstrapMemo =
          freshUntil === Number.POSITIVE_INFINITY ? "memoInfinite" : "memoTrue";
      }

      return freshUntil !== Number.POSITIVE_INFINITY;
    }

    if (trace !== undefined) {
      trace.bootstrapMemo = "freshFetch";
    }

    const bootstrap = yield* issuerCall(() =>
      directory.directoryBootstrap(configured)
    );

    const at = yield* Clock.currentTimeMillis;

    memo.views.set(
      key,
      bootstrap ? at + BOOTSTRAP_TTL_MILLIS : Number.POSITIVE_INFINITY
    );

    return bootstrap;
  }
);

const registeredDid = Effect.fn("Directory.registeredDid")(
  function* registeredDid(
    memo: SignerMemo,
    directory: DirectoryLookup,
    signer: string
  ) {
    const now = yield* Clock.currentTimeMillis;

    if (now < (memo.registered.get(signer) ?? 0)) {
      return true;
    }

    const known = yield* issuerCall(() => directory.directoryDocument(signer));

    if (Option.isSome(Option.fromNullishOr(known))) {
      const at = yield* Clock.currentTimeMillis;

      memo.registered.set(signer, at + SIGNER_CACHE_TTL_MILLIS);

      return true;
    }

    return false;
  }
);

const registeredSigner = Effect.fn("DidResolver.registeredSigner")(
  function* registeredSigner(
    memo: SignerMemo,
    directory: DirectoryLookup,
    signer: string
  ) {
    if (yield* registeredDid(memo, directory, signer)) {
      return true;
    }

    if (memo.unregistered.get(signer) === undefined) {
      memo.unregistered.set(signer, yield* Clock.currentTimeMillis);
      yield* Effect.logWarning("Directory unregistered signer").pipe(
        Effect.annotateLogs({ did: signer })
      );
    }

    return yield* failure("NotRegistered", 401);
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

  const memo = memoOf(namespace);
  const directory = namespace.getByName(issuerInstance);

  const gate = yield* cachedBootstrap(
    memo,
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

  return yield* gate === "registered"
    ? registeredSigner(memo, directory, signer).pipe(Effect.as(gate))
    : Effect.succeed(gate);
});

const backfillWarning = (outcome: string) => {
  if (outcome === "conflict") {
    return Effect.logWarning(
      "Directory backfill refused: the Issuer holds a different document for this signer"
    );
  }

  return outcome === "backfilled" || outcome === "present"
    ? Effect.void
    : Effect.logWarning("Directory backfill skipped").pipe(
        Effect.annotateLogs({ reason: outcome })
      );
};

const backfillSigner = Effect.fn("DidResolver.backfillSigner")(
  function* backfillSigner(
    env: Pick<DocumentBindings, "ISSUER">,
    json: string,
    did: string,
    observation?: LookupDispatchObservation
  ) {
    const namespace = env.ISSUER;

    if (namespace === undefined) {
      return;
    }

    const memo = memoOf(namespace);
    const now = yield* Clock.currentTimeMillis;

    if (now < (memo.backfillRetryAt.get(did) ?? 0)) {
      return;
    }

    const retryAt = (at: number) =>
      Effect.sync(() => {
        memo.backfillRetryAt.set(did, at);
      });

    const backfill =
      observation === undefined
        ? issuerCall(() =>
            namespace
              .getByName(issuerInstance)
              .backfillDirectoryDocument(json, true, did)
          )
        : Effect.gen(function* observedBackfill() {
            const singleton = yield* Effect.try({
              catch: () => failure("MailboxUnavailable", 503),
              try: () => namespace.getByName(issuerInstance),
            });

            if (singleton.observeSignerBackfill === undefined) {
              observation.trace.reachMissing = true;

              return yield* issuerCall(() =>
                singleton.backfillDirectoryDocument(json, true, did)
              );
            }

            const result = yield* issuerCall(
              () =>
                singleton.observeSignerBackfill?.(
                  json,
                  did,
                  observation.candidate
                ) ?? Promise.reject(failure("MailboxUnavailable", 503))
            );

            recordCandidateReach(observation.trace, result.reach);

            return result.outcome;
          }).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                observation.trace.reachMissing = true;
              })
            )
          );

    yield* backfill.pipe(
      Effect.tap(() => retryAt(Number.POSITIVE_INFINITY)),
      Effect.flatMap(backfillWarning),
      Effect.tapError(() =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => retryAt(at + BOOTSTRAP_TTL_MILLIS)),
          Effect.andThen(
            Effect.logWarning(
              "Directory backfill failed; authentication continues"
            )
          )
        )
      ),
      Effect.ignore,
      Effect.annotateLogs({ did })
    );
  }
);

const requireRegistration = Effect.fn("Directory.requireRegistration")(
  function* requireRegistration(
    env: Pick<PeerBindings, "ISSUER" | "NAME_STATE_VIEWS">,
    peer: string,
    trace?: LookupTrace
  ) {
    const namespace = env.ISSUER;

    if (namespace === undefined) {
      return yield* failure("MailboxUnavailable", 503);
    }

    const directory = yield* Effect.try({
      catch: () => failure("MailboxUnavailable", 503),
      try: () => namespace.getByName(issuerInstance),
    });

    const memo = memoOf(namespace);

    if (yield* cachedBootstrap(memo, directory, env.NAME_STATE_VIEWS, trace)) {
      return "bootstrapBypass" as const;
    }

    if (!(yield* registeredDid(memo, directory, peer))) {
      return yield* failure("NotRegistered", 404);
    }

    return "issuerPositive" as const;
  }
);

export const checkRecipientRegistration = Effect.fn(
  "Directory.checkRecipientRegistration"
)(function* checkRecipientRegistration(
  env: Pick<PeerBindings, "DID_DOCUMENTS" | "ISSUER" | "NAME_STATE_VIEWS">,
  did: string
) {
  if (configuredDocuments(env).some((document) => document.id === did)) {
    return;
  }

  yield* requireRegistration(env, did).pipe(
    Effect.catchIf(
      (error) => error.error !== "NotRegistered",
      () =>
        Effect.logWarning(
          "Recipient directory check unavailable; mailbox admission continues"
        ).pipe(Effect.annotateLogs({ did }))
    )
  );
});

export const peerDocument = (
  env: PeerBindings,
  issuer: string,
  did: string,
  cached?: string,
  trace?: LookupTrace
) => {
  const configured = configuredDocuments(env);
  const isConfigured = configured.some((candidate) => candidate.id === did);

  return lookupPeerDocument(
    {
      configured,
      registered: Effect.fn("Directory.peerRegistration")(
        function* peerRegistration(peer) {
          if (trace !== undefined) {
            trace.registeredCalls += 1;
            trace.dispatch = "none";
          }

          if (isConfigured) {
            if (trace !== undefined) {
              trace.decision = "configured";
            }

            return Option.getOrUndefined(Option.none<string>());
          }

          if (cached !== undefined) {
            if (trace !== undefined) {
              trace.decision = "cachedDocument";
            }

            return cached;
          }

          const registration = requireRegistration(env, peer, trace);

          const decision = yield* trace === undefined
            ? registration
            : registration.pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    trace.decision =
                      error.error === "NotRegistered"
                        ? "issuerNegative"
                        : "unavailable";
                  })
                )
              );

          if (trace !== undefined) {
            trace.decision = decision;
          }

          return yield* Effect.tryPromise({
            catch: () => failure("MailboxUnavailable", 503),
            try: () => {
              if (trace !== undefined) {
                trace.dispatch = "attempted";
              }

              return env.MAILBOX.getByName(peer).registeredDocument();
            },
          });
        }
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
  readonly MAILBOX: LookupDocumentMailbox;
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
  directoryOnly = false,
  observation?: LookupDispatchObservation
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
        yield* backfillSigner(env, registered, did, observation);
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
