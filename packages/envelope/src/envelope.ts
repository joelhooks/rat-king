/* oxlint-disable typescript/promise-function-async -- Effect's lazy HPKE Promise adapters do not need redundant async wrappers. */
import { Aes128Gcm, CipherSuite, HkdfSha256 } from "@hpke/core";
import * as Defs from "@rat-king/lexicon/defs";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  aadBytes,
  canonical,
  plaintext,
  plaintextEnc,
  signingBytes,
  supported,
} from "./canonical.ts";
import { sign } from "./es256.ts";
import type { Es256Signer } from "./es256.ts";
import { EnvelopeFailure } from "./failure.ts";
import { CompatibleP256Kem } from "./hpke-p256.ts";
import { openPlaintext, verifySigned } from "./signed.ts";
import type { ResolveSigningKey } from "./signed.ts";
import { cryptoOperation } from "./webcrypto.ts";

export const reviewStatus = "unreviewed";

export const hpke = new CipherSuite({
  aead: new Aes128Gcm(),
  kdf: new HkdfSha256(),
  kem: new CompatibleP256Kem(),
});

export const info = new TextEncoder().encode("sh.mschf.ratking.hpke.v1");

export interface SealRequest {
  readonly payload: Defs.SigningPayloadValue;
  readonly signingKeyId: string;
  readonly signingKey: CryptoKey | Es256Signer;
  readonly recipientKeyId: string;
  readonly recipientKey?: CryptoKey;
}

export const signEnvelopeInner = Effect.fn("Envelope.signInner")(
  function* signEnvelopeInner(request: SealRequest) {
    const { payload } = request;

    if (
      !supported(payload) ||
      request.recipientKeyId !== payload.aad.recipientKeyId ||
      !request.recipientKeyId.startsWith(`${payload.aad.recipientDid}#`) ||
      !request.signingKeyId.startsWith(`${payload.aad.senderDid}#`)
    ) {
      return yield* Effect.fail(
        new EnvelopeFailure({
          reason: "Unsupported envelope or unauthorized key id",
        })
      );
    }

    const validated = yield* Schema.decodeUnknownEffect(
      Schema.toType(Defs.SigningPayload)
    )(payload);

    const bytes = signingBytes(validated);
    const signature = yield* sign(request.signingKey, bytes);

    const signed = yield* Schema.decodeUnknownEffect(
      Schema.toType(Defs.SignedMessage)
    )({
      appSignature: {
        algorithm: "ES256",
        keyId: request.signingKeyId,
        signature,
      },
      canonicalSigningBytes: bytes,
    });

    return canonical(signed);
  }
);

export const sealEnvelopeInner = Effect.fn("Envelope.sealInner")(
  function* sealEnvelopeInner(
    payload: Pick<Defs.EncryptedEnvelopeValue, "aad" | "suite" | "version">,
    inner: Uint8Array,
    recipientPublicKey: CryptoKey,
    cipher: CipherSuite = hpke
  ) {
    const context = yield* cryptoOperation(() =>
      cipher.createSenderContext({ info, recipientPublicKey })
    );

    const header = {
      aad: payload.aad,
      enc: new Uint8Array(context.enc),
      suite: payload.suite,
      version: payload.version,
    };

    const ciphertext = yield* cryptoOperation(() =>
      context.seal(inner, aadBytes(header))
    );

    return yield* Schema.decodeUnknownEffect(
      Schema.toType(Defs.EncryptedEnvelope)
    )({ ...header, ciphertext: new Uint8Array(ciphertext) });
  }
);

export const seal = Effect.fn("Envelope.seal")(function* seal(
  request: SealRequest
) {
  const { payload } = request;
  const inner = yield* signEnvelopeInner(request);

  if (plaintext(payload)) {
    return yield* Schema.decodeUnknownEffect(
      Schema.toType(Defs.EncryptedEnvelope)
    )({
      aad: payload.aad,
      ciphertext: inner,
      enc: plaintextEnc(),
      suite: payload.suite,
      version: payload.version,
    });
  }

  const recipientPublicKey = request.recipientKey;

  if (recipientPublicKey === undefined) {
    return yield* new EnvelopeFailure({
      reason: "Encryption requires a recipient key",
    });
  }

  return yield* sealEnvelopeInner(payload, inner, recipientPublicKey);
});

export type RecipientOpener = (
  envelope: Defs.EncryptedEnvelopeValue
) => Effect.Effect<Uint8Array, EnvelopeFailure>;

export const openCiphertext = Effect.fn("Envelope.openCiphertext")(
  function* openCiphertext(
    key: CryptoKey,
    envelope: Defs.EncryptedEnvelopeValue
  ) {
    const context = yield* cryptoOperation(() =>
      hpke.createRecipientContext({
        enc: envelope.enc,
        info,
        recipientKey: key,
      })
    );

    const opened = yield* cryptoOperation(() =>
      context.open(envelope.ciphertext, aadBytes(envelope))
    );

    return new Uint8Array(opened);
  }
);

export interface OpenRequest {
  readonly envelope: Defs.EncryptedEnvelopeValue;
  readonly recipientDid: string;
  readonly recipientKeyId: string;
  readonly recipientKey: CryptoKey | RecipientOpener;
  readonly resolveSigningKey: ResolveSigningKey;
}

export const open = Effect.fn("Envelope.open")(function* open(
  request: OpenRequest
) {
  const envelope = yield* Schema.decodeUnknownEffect(
    Schema.toType(Defs.EncryptedEnvelope)
  )(request.envelope);

  if (
    !supported(envelope) ||
    envelope.aad.recipientDid !== request.recipientDid ||
    envelope.aad.recipientKeyId !== request.recipientKeyId ||
    !request.recipientKeyId.startsWith(`${request.recipientDid}#`)
  ) {
    return yield* Effect.fail(
      new EnvelopeFailure({ reason: "Unsupported envelope or wrong recipient" })
    );
  }

  if (plaintext(envelope)) {
    return yield* openPlaintext(envelope, request.resolveSigningKey);
  }

  const key = request.recipientKey;

  const opened = yield* Predicate.isFunction(key)
    ? key(envelope)
    : openCiphertext(key, envelope);

  return yield* verifySigned(envelope, opened, request.resolveSigningKey);
});

export {
  aadBytes,
  canonical,
  canonicalDecode,
  concatenate,
  equalBytes,
  plaintext,
  plaintextEnc,
  plaintextSuite,
  signatureDomain,
  signingBytes,
  supported,
  suite,
} from "./canonical.ts";

export { openPlaintext, verifySigned } from "./signed.ts";

export type { ResolveSigningKey } from "./signed.ts";

export { lowS, normalizeSignature, p256Order, sign, verify } from "./es256.ts";

export { EnvelopeFailure } from "./failure.ts";

export { cryptoOperation } from "./webcrypto.ts";
