/* oxlint-disable typescript/promise-function-async -- Effect wraps the Promise from the standard KEM adapter. */
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { Effect, Schema } from "effect";
import { expect, vi } from "vitest";

import { sealWitnessedAsk, witnessedInner } from "../src/ask-witness.ts";
import { canonical, plaintextSuite } from "../src/canonical.ts";
import {
  hpke,
  openCiphertext,
  seal,
  sealEnvelopeInner,
} from "../src/envelope.ts";
import { CompatibleP256Kem } from "../src/hpke-p256.ts";
import { cryptoOperation } from "../src/webcrypto.ts";
import { payload, recipientDid, senderDid, testKeys } from "./helpers.ts";

it.effect.prop(
  "witnessed asks use standard HPKE and bind the original seed and signed bytes",
  [Schema.String],
  ([text]) =>
    Effect.gen(function* compareSeals() {
      const keys = yield* testKeys();
      const message = { ...payload(), body: new TextEncoder().encode(text) };

      const request = {
        payload: message,
        recipientKey: keys.recipient.publicKey,
        recipientKeyId: `${recipientDid}#encryption`,
        signingKey: keys.sender.privateKey,
        signingKeyId: `${senderDid}#atproto`,
      };

      const random = vi.spyOn(crypto, "getRandomValues");

      const [first, other] = yield* Effect.all([
        sealWitnessedAsk(request),
        sealWitnessedAsk({
          ...request,
          payload: { ...message, body: new TextEncoder().encode(`${text}!`) },
        }),
      ]).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            try {
              expect(
                random.mock.calls.map(([bytes]) => bytes?.byteLength)
              ).toEqual([32, 32]);
            } finally {
              random.mockRestore();
            }
          })
        )
      );

      const { envelope, witness } = first;

      expect(witness.seed).toHaveLength(32);
      expect(witness.seed).not.toEqual(other.witness.seed);
      expect(
        yield* openCiphertext(keys.recipient.privateKey, envelope)
      ).toEqual(witness.inner);
      expect(
        yield* witnessedInner(envelope, request.recipientKey, witness)
      ).toEqual(witness.inner);
      expect(
        yield* Effect.flip(
          witnessedInner(envelope, request.recipientKey, {
            ...witness,
            seed: other.witness.seed,
          })
        )
      ).toMatchObject({
        reason: "Ask witness does not match admitted ciphertext",
      });
      expect(
        yield* Effect.flip(
          witnessedInner(envelope, request.recipientKey, {
            ...witness,
            inner: other.witness.inner,
          })
        )
      ).toMatchObject({
        reason: "Ask witness does not match admitted ciphertext",
      });

      const pair = yield* cryptoOperation(() =>
        hpke.kem.deriveKeyPair(witness.seed)
      );

      const mocked = vi
        .spyOn(CompatibleP256Kem.prototype, "generateKeyPair")
        .mockResolvedValueOnce(pair);

      const standard = yield* sealEnvelopeInner(
        message,
        witness.inner,
        request.recipientKey
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            mocked.mockRestore();
          })
        )
      );

      expect(canonical(standard)).toEqual(canonical(envelope));
    }),
  { arbitrary: { runs: 6 } }
);

it.effect("witnesses apply only to the exact encrypted ask and recipient", () =>
  Effect.gen(function* rejectWitnessSubstitution() {
    const keys = yield* testKeys();
    const wrongKey = yield* cryptoOperation(() => hpke.kem.generateKeyPair());

    const request = {
      payload: payload(),
      recipientKey: keys.recipient.publicKey,
      recipientKeyId: `${recipientDid}#encryption`,
      signingKey: keys.sender.privateKey,
      signingKeyId: `${senderDid}#atproto`,
    };

    const { recipientKey: _omitted, ...withoutRecipient } = request;

    const clearRequest = {
      ...request,
      payload: { ...request.payload, suite: plaintextSuite },
    };

    const clear = yield* seal(clearRequest);
    const { envelope, witness } = yield* sealWitnessedAsk(request);

    for (const invalid of [withoutRecipient, clearRequest]) {
      expect(yield* Effect.flip(sealWitnessedAsk(invalid))).toMatchObject({
        reason: "Expected an encrypted ask and recipient key",
      });
    }

    expect(
      yield* Effect.flip(witnessedInner(clear, request.recipientKey, witness))
    ).toMatchObject({ reason: "Not an encrypted ask" });
    const ciphertext = new Uint8Array(envelope.ciphertext);
    ciphertext[0] = ((ciphertext[0] ?? 0) + 1) % 256;

    const altered = {
      ...envelope,
      aad: {
        ...envelope.aad,
        expiresAt:
          request.payload.aad.expiresAt === undefined
            ? "2026-01-01T00:00:00.000Z"
            : "2026-01-02T00:00:00.000Z",
      },
    };

    const check = Schema.decodeUnknownEffect(
      Schema.toType(Defs.EncryptedEnvelope)
    );

    for (const [changed, recipient] of [
      [envelope, wrongKey.publicKey],
      [yield* check({ ...envelope, ciphertext }), request.recipientKey],
      [yield* check(altered), request.recipientKey],
    ] as const) {
      expect(
        yield* Effect.flip(witnessedInner(changed, recipient, witness))
      ).toMatchObject({
        reason: "Ask witness does not match admitted ciphertext",
      });
    }

    expect(
      yield* Effect.flip(
        witnessedInner(envelope, request.recipientKey, {
          ...witness,
          seed: witness.seed.subarray(0, 31),
        })
      )
    ).toBeInstanceOf(Schema.SchemaError);
  })
);
