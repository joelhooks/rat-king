/* oxlint-disable typescript/promise-function-async -- Effect wraps the Promise from the standard KEM adapter. */
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect, vi } from "vitest";

import { sealWitnessedAsk, witnessedInner } from "../src/ask-witness.ts";
import { canonical } from "../src/canonical.ts";
import { hpke, openCiphertext, sealEnvelopeInner } from "../src/envelope.ts";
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
