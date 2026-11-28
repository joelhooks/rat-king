import { it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClient } from "effect/http";
import { expect } from "vitest";

import {
  authenticateClaims,
  base64url,
  Claims,
  getClaimsDiagnostics,
  ReplayAuthority,
  staticResolver,
} from "../src/auth.ts";
import { ownIdentity, prepare } from "../src/prepare.ts";
import { document, identity } from "./identity.ts";

const serial = Schema.Int.check(
  Schema.isBetween({ maximum: 10_000, minimum: 1 })
);

const auth = Layer.merge(
  staticResolver([]),
  Layer.succeed(ReplayAuthority, {
    consume: () => Effect.die("Unexpected replay consumption"),
  })
);

const encode = (value: Schema.Json) =>
  base64url(new TextEncoder().encode(JSON.stringify(value)));

const decode = Schema.decodeUnknownOption(Claims);

const claimsAt = (now: number) => ({
  aud: "did:web:service.example.invalid",
  exp: now + 60,
  iat: now,
  iss: "did:web:sender.example.invalid",
  jti: "synthetic-example-claims",
  lxm: "sh.example.mail.send",
});

it.prop(
  "numeric strings are not epoch seconds in service claims",
  [serial, Schema.Literals(["iat", "exp"])],
  ([now, key]) => {
    const claims = claimsAt(now);
    expect(decode({ ...claims, [key]: String(claims[key]) })._tag).toBe("None");
  }
);

it.prop(
  "a subsecond time cannot be represented in a service claim",
  [serial, Schema.Literals(["iat", "exp"])],
  ([now, key]) => {
    const claims = claimsAt(now);
    expect(decode({ ...claims, [key]: claims[key] + 0.5 })._tag).toBe("None");
  }
);

it.prop(
  "replay IDs shorter than sixteen characters fail decoding",
  [Schema.Int.check(Schema.isBetween({ maximum: 15, minimum: 0 }))],
  ([size]) => {
    expect(decode({ ...claimsAt(1), jti: "a".repeat(size) })._tag).toBe("None");
  }
);

it.effect.prop(
  "an expiry equal to future issue time is refused even within clock skew",
  [serial, Schema.Int.check(Schema.isBetween({ maximum: 60, minimum: 1 }))],
  ([now, skew]) =>
    Effect.gen(function* emptyWindow() {
      const claims = { ...claimsAt(now), exp: now + skew, iat: now + skew };
      const authorization = `Bearer ${encode({ alg: "ES256" })}.${encode(claims)}.AA`;

      const refusal = yield* authenticateClaims({
        audience: claims.aud,
        authorization,
        now: now * 1000,
        nsid: claims.lxm,
        skewSeconds: skew,
      }).pipe(Effect.provide(auth), Effect.flip);

      expect(getClaimsDiagnostics(refusal)).toEqual({
        check: "exp-before-iat",
        claimedIssuer: claims.iss,
      });
    })
);

it.effect.prop(
  "unparseable claim times are refused without assigning a semantic claim diagnostic",
  [serial],
  ([now]) =>
    Effect.gen(function* malformedTime() {
      const claims = claimsAt(now);
      const authorization = `Bearer ${encode({ alg: "ES256" })}.${encode({ ...claims, exp: `${now}` })}.AA`;

      const refusal = yield* authenticateClaims({
        audience: claims.aud,
        authorization,
        now: now * 1000,
        nsid: claims.lxm,
      }).pipe(Effect.provide(auth), Effect.flip);

      expect(refusal.status).toBe(401);
      expect(getClaimsDiagnostics(refusal)).toBeUndefined();
    })
);

const network = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("Preparation must not use the network"))
);

const options = (n: number) => ({
  endpoint: "https://mailbox.example.invalid",
  serviceDid: `did:web:service-${n}.example.invalid`,
});

it.effect.prop(
  "a copied own-identity handle cannot authorize preparation",
  [serial],
  ([n]) =>
    Effect.gen(function* opaqueOwn() {
      const own = yield* ownIdentity(
        yield* identity(`did:web:sender-${n}.example.invalid`)
      );

      const refusal = yield* prepare({
        ...options(n),
        own: { ...own },
        peers: [],
      }).pipe(Effect.provide(network), Effect.flip);

      expect(refusal.reason).toBe("Unknown own identity handle");
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "conflicting initial peer documents are rejected regardless of their order",
  [serial, Schema.Boolean],
  ([n, reversed]) =>
    Effect.gen(function* duplicatePeer() {
      const did = `did:web:peer-${n}.example.invalid`;

      const own = yield* ownIdentity(
        yield* identity(`did:web:sender-${n}.example.invalid`)
      );

      const first = yield* document(yield* identity(did));
      const second = yield* document(yield* identity(did));

      const refusal = yield* prepare({
        ...options(n),
        own,
        peers: reversed ? [second, first] : [first, second],
      }).pipe(Effect.provide(network), Effect.result);

      expect(refusal).toMatchObject({
        failure: { reason: "Conflicting peer documents" },
      });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "exact duplicate initial documents remain admissible without fetching a directory",
  [serial],
  ([n]) =>
    Effect.gen(function* equalPeer() {
      const own = yield* ownIdentity(
        yield* identity(`did:web:sender-${n}.example.invalid`)
      );

      const peer = yield* document(
        yield* identity(`did:web:peer-${n}.example.invalid`)
      );

      const prepared = yield* prepare({
        ...options(n),
        own,
        peers: [peer, { ...peer }],
      }).pipe(Effect.provide(network));

      expect((yield* prepared.seal(peer.id, "fixture")).aad.recipientDid).toBe(
        peer.id
      );
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 8 } }
);
