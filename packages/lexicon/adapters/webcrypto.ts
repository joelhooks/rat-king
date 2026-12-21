import { Effect, Layer } from "effect";
import * as Base64Url from "effect/encoding/Base64Url";

/* oxlint-disable typescript/promise-function-async -- WebCrypto methods are lazy Promise boundaries for Effect.tryPromise. */
import { Signatures, TrustFailure } from "../trust.ts";
import type { PublicKeyValue } from "../trust.ts";

const cryptoFailure = () =>
  new TrustFailure({ reason: "Cryptographic operation failed" });

const importedKeys = new Map<
  string,
  Effect.Success<ReturnType<typeof importKey>>
>();

const verifiedRevocations = new Map<string, Uint8Array>();

const remember = <A>(
  cache: Map<string, A>,
  capacity: number,
  id: string,
  value: A
) => {
  if (cache.size >= capacity) {
    const first = cache.keys().next();

    if (first.done !== true) {
      cache.delete(first.value);
    }
  }

  cache.set(id, value);
};

const importKey = (key: PublicKeyValue) =>
  Effect.tryPromise({
    catch: cryptoFailure,
    try: () =>
      crypto.subtle.importKey(
        "jwk",
        { crv: key.crv, kty: key.kty, x: key.x, y: key.y },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      ),
  });

export const signatures = Layer.succeed(
  Signatures,
  Signatures.of({
    digest: Effect.fn("Signatures.digest")(function* digestBytes(bytes) {
      const hash = yield* Effect.tryPromise({
        catch: cryptoFailure,
        try: () => crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)),
      });

      return Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, "0")
      ).join("");
    }),
    verify: Effect.fn("Signatures.verify")(function* verifyBytes(
      key: PublicKeyValue,
      bytes,
      signature,
      purpose
    ) {
      const { crv, kty, x, y } = key;
      const keyId = JSON.stringify([crv, kty, x, y]);

      const entry =
        purpose === "revocation" &&
        bytes.length <= 2048 &&
        signature.length === 86
          ? JSON.stringify([keyId, signature])
          : undefined;

      const prior =
        entry === undefined ? undefined : verifiedRevocations.get(entry);

      if (
        prior !== undefined &&
        prior.length === bytes.length &&
        prior.every((byte, index) => bytes[index] === byte)
      ) {
        return true;
      }

      const decoded = yield* Effect.fromResult(
        Base64Url.decode(signature)
      ).pipe(Effect.mapError(cryptoFailure));

      const cached = importedKeys.get(keyId);
      const imported = cached ?? (yield* importKey({ crv, kty, x, y }));

      if (cached === undefined) {
        remember(importedKeys, 64, keyId, imported);
      }

      const message = Uint8Array.from(bytes);

      const valid = yield* Effect.tryPromise({
        catch: cryptoFailure,
        try: () =>
          crypto.subtle.verify(
            { hash: "SHA-256", name: "ECDSA" },
            imported,
            Uint8Array.from(decoded),
            message
          ),
      });

      if (valid && entry !== undefined) {
        remember(verifiedRevocations, 512, entry, message);
      }

      return valid;
    }),
  })
);
