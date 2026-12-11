// @effect-diagnostics asyncFunction:off -- HPKE's public KEM extension point returns native Promises.
import { Aes128Gcm, CipherSuite, HkdfSha256 } from "@hpke/core";
import type * as Defs from "@rat-king/lexicon/defs";
import { Effect, Schema } from "effect";

import { canonical, equalBytes, plaintext, supported } from "./canonical.ts";
import { sealEnvelopeInner, signEnvelopeInner } from "./envelope.ts";
import type { SealRequest } from "./envelope.ts";
import { EnvelopeFailure } from "./failure.ts";
import { CompatibleP256Kem } from "./hpke-p256.ts";

class AskKem extends CompatibleP256Kem {
  private readonly seed: Uint8Array;

  constructor(seed: Uint8Array) {
    super();
    this.seed = seed;
  }

  override async generateKeyPair(): Promise<CryptoKeyPair> {
    return await this.deriveKeyPair(this.seed);
  }
}

export const AskWitness = Schema.Struct({
  inner: Schema.Uint8ArrayFromBase64Url,
  seed: Schema.Uint8ArrayFromBase64Url.check(
    Schema.makeFilter((bytes) => bytes.length === 32)
  ),
});

export type AskWitnessValue = typeof AskWitness.Type;

const reSeal = (
  header: Pick<Defs.EncryptedEnvelopeValue, "aad" | "suite" | "version">,
  recipient: CryptoKey,
  witness: AskWitnessValue
) =>
  sealEnvelopeInner(
    header,
    witness.inner,
    recipient,
    new CipherSuite({
      aead: new Aes128Gcm(),
      kdf: new HkdfSha256(),
      kem: new AskKem(witness.seed),
    })
  );

export const sealWitnessedAsk = Effect.fn("Envelope.sealWitnessedAsk")(
  function* sealWitnessedAsk(request: SealRequest) {
    const { payload, recipientKey } = request;

    if (
      recipientKey === undefined ||
      plaintext(payload) ||
      !supported(payload)
    ) {
      return yield* new EnvelopeFailure({
        reason: "Expected an encrypted ask and recipient key",
      });
    }

    const inner = yield* signEnvelopeInner(request);

    const seed = yield* Effect.sync(() =>
      crypto.getRandomValues(new Uint8Array(32))
    );

    const witness = { inner, seed };
    const envelope = yield* reSeal(payload, recipientKey, witness);

    return { envelope, witness };
  }
);

export const witnessedInner = Effect.fn("Envelope.witnessedInner")(
  function* witnessedInner(
    envelope: Defs.EncryptedEnvelopeValue,
    recipient: CryptoKey,
    raw: AskWitnessValue
  ) {
    if (plaintext(envelope) || !supported(envelope)) {
      return yield* new EnvelopeFailure({ reason: "Not an encrypted ask" });
    }

    const witness = yield* Schema.decodeEffect(Schema.toType(AskWitness))(raw);
    const reproduced = yield* reSeal(envelope, recipient, witness);

    if (!equalBytes(canonical(envelope), canonical(reproduced))) {
      return yield* new EnvelopeFailure({
        reason: "Ask witness does not match admitted ciphertext",
      });
    }

    return witness.inner;
  }
);
