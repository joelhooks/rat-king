import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { signatures } from "../adapters/webcrypto.ts";
import { Signatures, signingBytes, verifyInvite } from "../trust.ts";
import {
  fixture,
  issuerKeyId,
  now,
  sign,
  testAuthority,
} from "./trust-helpers.ts";

it.effect.prop(
  "warm revocation verification remains bound to exact bytes, signature, issuer key and current snapshot",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* checkRevocations() {
      const sample = yield* fixture;
      const { host, guest, invite, revocation } = sample;

      const scope = {
        handle: "ext/example/guest",
        recipient: "lobby",
        subject: invite.record.subject,
        subjectKey: sample.fingerprint,
      };

      const record = {
        ...revocation.record,
        invite: Math.abs(n).toString(16).padStart(64, "0"),
      };

      const bytes = signingBytes(record, issuerKeyId);
      const signature = yield* sign(host.keys.privateKey, bytes);
      const unrelated = { ...revocation, record, signature };
      const crypto = yield* Signatures;
      const verify = verifyInvite(invite, scope, now);

      const valid = verify.pipe(
        Effect.provide(testAuthority(host.publicKey, [unrelated]))
      );

      expect(yield* valid).toEqual(yield* valid);
      expect(
        yield* crypto.verify(guest.publicKey, bytes, signature, "revocation")
      ).toBe(false);
      expect(
        yield* crypto.verify(
          host.publicKey,
          bytes,
          revocation.signature,
          "revocation"
        )
      ).toBe(false);
      const forged = { ...unrelated, record: revocation.record };
      expect(
        (yield* verify.pipe(
          Effect.provide(testAuthority(host.publicKey, [forged])),
          Effect.flip
        )).reason
      ).toBe("Invalid record signature");
      expect(
        (yield* verify.pipe(
          Effect.provide(
            testAuthority(host.publicKey, [unrelated, revocation])
          ),
          Effect.flip
        )).reason
      ).toBe("Invite has been revoked");
    }).pipe(Effect.provide(signatures)),
  { arbitrary: { runs: 10 } }
);
