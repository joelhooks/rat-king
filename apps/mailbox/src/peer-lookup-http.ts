/* oxlint-disable typescript/promise-function-async -- Lazy Durable Object RPC and HTTP body adapters. */
import { verify } from "@rat-king/envelope/envelope";
import { Clock, Effect, Layer, Schema } from "effect";

import { DidResolver, unbase64url } from "./auth.ts";
import type { Bindings } from "./bindings.ts";
import { bundle } from "./bundle.ts";
import { didAllowlist, documentsLayer } from "./documents.ts";
import { failure } from "./failure.ts";
import { issuerInstance } from "./issuer-policy.ts";
import { mailboxCall } from "./name-tickets.ts";
import {
  armPeerLookupNsid,
  closePeerLookupNsid,
  discardPeerLookupNsid,
  CorrelationId,
  maxArmMillis,
  peerLookupArmBytes,
  readPeerLookupNsid,
  SignedPeerLookupArm,
} from "./peer-lookup-evidence.ts";
import type { PeerLookupWindow } from "./peer-lookup-evidence.ts";

export const isLookupEvidenceAdmin = (nsid: string) =>
  nsid === armPeerLookupNsid ||
  nsid === closePeerLookupNsid ||
  nsid === discardPeerLookupNsid ||
  nsid === readPeerLookupNsid;

export const peerLookupOperatorDocuments = (env: Bindings) =>
  Layer.effect(
    DidResolver,
    Effect.gen(function* operatorDocuments() {
      const delegate = yield* DidResolver;
      const operators = didAllowlist(env.OPERATOR_DIDS);

      return DidResolver.of({
        resolve: (did, keyId, purpose) =>
          !did.startsWith("did:web:") && operators.includes(did)
            ? Effect.fail(failure("UnsupportedOperatorDid", 403))
            : delegate.resolve(did, keyId, purpose),
      });
    })
  ).pipe(Layer.provide(documentsLayer(env, true)));

const jsonBody = (request: Request) =>
  Effect.tryPromise({
    catch: () => failure("InvalidRequest"),
    try: () => request.json(),
  });

const privateJson = (
  value: typeof SignedPeerLookupArm.Type | PeerLookupWindow
) =>
  Response.json(value, {
    headers: { "cache-control": "no-store" },
  });

const armLookup = Effect.fn("Issuer.armLookup")(function* armLookup(
  request: Request,
  caller: string,
  hasContext: boolean,
  directory: NonNullable<Bindings["ISSUER"]>
) {
  if (!hasContext) {
    return yield* failure("EvidenceContextMissing", 503);
  }

  const signed = yield* jsonBody(request).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SignedPeerLookupArm)),
    Effect.mapError(() => failure("InvalidRequest"))
  );

  const { grant, keyId, operatorDid, signature } = signed;
  const now = yield* Clock.currentTimeMillis;

  if (operatorDid !== caller || keyId !== `${caller}#atproto`) {
    return yield* failure("Forbidden", 403);
  }

  if (grant.issuerCommit !== bundle.commit) {
    return yield* failure("InvalidRequest");
  }

  if (grant.expiresAt <= now || grant.expiresAt - now > maxArmMillis) {
    return yield* failure("InvalidArmExpiry", 400);
  }

  const resolver = yield* DidResolver;
  const key = yield* resolver.resolve(caller, keyId, "authentication");

  const valid = yield* verify(
    key,
    peerLookupArmBytes(signed),
    unbase64url(signature)
  ).pipe(Effect.mapError(() => failure("Forbidden", 403)));

  if (!valid) {
    return yield* failure("Forbidden", 403);
  }

  const installed = yield* mailboxCall(() =>
    directory.getByName(issuerInstance).armPeerLookup(grant, caller)
  );

  switch (installed) {
    case "installed": {
      return privateJson(signed);
    }

    case "conflict": {
      return yield* failure("Conflict", 409);
    }

    case "capacity": {
      return yield* failure(
        "PeerLookupWindowCapacity",
        429,
        "Retained evidence windows fill the cap"
      );
    }

    case "receiptCapacity": {
      return yield* failure("PeerLookupReceiptCapacity", 429);
    }

    case "expiry": {
      return yield* failure("InvalidArmExpiry", 400);
    }

    case "forbidden": {
      return yield* failure("Forbidden", 403);
    }

    default: {
      return installed satisfies never;
    }
  }
});

export const peerLookupAdmin = Effect.fn("Issuer.peerLookupAdmin")(
  function* peerLookupAdmin(
    request: Request,
    url: URL,
    env: Bindings,
    caller: string,
    nsid: string,
    hasContext: boolean
  ) {
    if (!didAllowlist(env.OPERATOR_DIDS).includes(caller)) {
      return yield* failure("Forbidden", 403);
    }

    const read = nsid === readPeerLookupNsid;

    if (request.method !== (read ? "GET" : "POST")) {
      return yield* failure("InvalidRequest");
    }

    const directory = env.ISSUER;

    if (directory === undefined) {
      return yield* failure("MailboxUnavailable", 503);
    }

    const singleton = () => directory.getByName(issuerInstance);

    if (nsid === armPeerLookupNsid) {
      return yield* armLookup(request, caller, hasContext, directory);
    }

    if (nsid === discardPeerLookupNsid) {
      const { correlationId, force } = yield* jsonBody(request).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({
              correlationId: CorrelationId,
              force: Schema.optionalKey(Schema.Boolean),
            })
          )
        ),
        Effect.mapError(() => failure("InvalidRequest"))
      );

      const result = yield* mailboxCall(() =>
        singleton().discardPeerLookup(correlationId, force === true, caller)
      );

      switch (result) {
        case "discarded": {
          return new Response(null, {
            headers: { "cache-control": "no-store" },
            status: 204,
          });
        }

        case "missing": {
          return yield* failure("NotFound", 404);
        }

        case "unread": {
          return yield* failure("PeerLookupUnread", 409);
        }

        case "forbidden": {
          return yield* failure("Forbidden", 403);
        }

        default: {
          return result satisfies never;
        }
      }
    }

    const { correlationId } = yield* (
      read
        ? Effect.succeed(
            url.searchParams.size === 1
              ? { correlationId: url.searchParams.get("correlationId") }
              : undefined
          )
        : jsonBody(request)
    ).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Struct({ correlationId: CorrelationId })
        )
      ),
      Effect.mapError(() => failure("InvalidRequest"))
    );

    const window = yield* mailboxCall<PeerLookupWindow | "corrupt" | null>(() =>
      singleton().readPeerLookup(correlationId, !read, caller)
    );

    if (window === "corrupt") {
      return yield* failure("PeerLookupCorrupt", 500);
    }

    return window === null
      ? yield* failure("NotFound", 404)
      : privateJson(window);
  }
);
