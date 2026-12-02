/* oxlint-disable typescript/promise-function-async -- Lazy Durable Object RPC and HTTP body adapters. */
import { verify } from "@rat-king/envelope/envelope";
import { Clock, Effect, Schema } from "effect";

import { DidResolver, unbase64url } from "./auth.ts";
import type { Bindings } from "./bindings.ts";
import { bundle } from "./bundle.ts";
import { didAllowlist } from "./documents.ts";
import { failure } from "./failure.ts";
import { issuerInstance } from "./issuer-policy.ts";
import { mailboxCall } from "./name-tickets.ts";
import {
  armPeerLookupNsid,
  closePeerLookupNsid,
  CorrelationId,
  peerLookupArmBytes,
  PeerLookupClaim,
  readPeerLookupNsid,
  SignedPeerLookupArm,
} from "./peer-lookup-evidence.ts";
import type { PeerLookupWindow } from "./peer-lookup-evidence.ts";

export const isLookupEvidenceAdmin = (nsid: string) =>
  nsid === armPeerLookupNsid ||
  nsid === closePeerLookupNsid ||
  nsid === readPeerLookupNsid;

export const lookupClaim = (headers: Headers, serviceDid: string) => {
  const correlationId = headers.get("x-ratking-lookup-correlation");

  if (correlationId === null) {
    return null;
  }

  return Schema.decodeUnknownOption(PeerLookupClaim)({
    correlationId,
    kind: headers.get("x-ratking-lookup-kind"),
    serviceDid,
  }).valueOrUndefined;
};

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

export const peerLookupAdmin = Effect.fn("Issuer.peerLookupAdmin")(
  function* peerLookupAdmin(
    request: Request,
    url: URL,
    env: Bindings,
    caller: string,
    nsid: string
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
      const signed = yield* jsonBody(request).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SignedPeerLookupArm)),
        Effect.mapError(() => failure("InvalidRequest"))
      );

      const { grant, keyId, operatorDid, signature } = signed;
      const now = yield* Clock.currentTimeMillis;

      if (operatorDid !== caller || keyId !== `${caller}#atproto`) {
        return yield* failure("Forbidden", 403);
      }

      if (grant.issuerCommit !== bundle.commit || grant.expiresAt <= now) {
        return yield* failure("InvalidRequest");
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
        singleton().armPeerLookup(grant, caller)
      );

      if (!installed) {
        return yield* failure("Conflict", 409);
      }

      return privateJson(signed);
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

    const window = yield* mailboxCall(() =>
      singleton().readPeerLookup(correlationId, !read, caller)
    );

    return window === null
      ? yield* failure("NotFound", 404)
      : privateJson(window);
  }
);
