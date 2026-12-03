import { it } from "@effect/vitest";
/* oxlint-disable typescript/promise-function-async -- Lazy WebCrypto adapter for Effect. */
import { verify } from "@rat-king/envelope/envelope";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { base64url, unbase64url } from "../src/auth.ts";
import {
  SignedPeerLookupArm,
  lookupTag,
  peerLookupArmBytes,
  peerLookupHeaders,
  PeerLookupKind,
} from "../src/peer-lookup-evidence.ts";
import vector from "./fixtures/peer-lookup-arm-v1.json" with { type: "json" };

it.effect(
  "the v1 arm serializer and verifier accept the pinned cross-language vector",
  () =>
    Effect.gen(function* armVector() {
      const signed = yield* Schema.decodeEffect(SignedPeerLookupArm)(
        vector.signed
      );

      const key = yield* cryptoOperation(() =>
        crypto.subtle.importKey(
          "jwk",
          vector.publicKey,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["verify"]
        )
      );

      const bytes = peerLookupArmBytes(signed);

      expect(peerLookupHeaders).toEqual(vector.headers);
      expect(PeerLookupKind.literals).toEqual(vector.kinds);

      for (const kind of vector.kinds) {
        const { correlationId } = signed.grant;

        const headers = new Headers({
          [vector.headers.correlation]: correlationId,
          [vector.headers.kind]: kind,
        });

        expect(lookupTag(headers)).toEqual({ correlationId, kind });
      }

      expect(base64url(bytes)).toBe(vector.signingBytes);
      expect(yield* verify(key, bytes, unbase64url(signed.signature))).toBe(
        true
      );

      const high = unbase64url(vector.highSSignature);

      const mathematicallyValid = yield* cryptoOperation(() =>
        crypto.subtle.verify(
          { hash: "SHA-256", name: "ECDSA" },
          key,
          new Uint8Array(high),
          new Uint8Array(bytes)
        )
      );

      expect(mathematicallyValid).toBe(true);
      expect(yield* verify(key, bytes, high)).toBe(false);
    })
);
