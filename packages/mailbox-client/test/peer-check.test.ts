/* oxlint-disable typescript/promise-function-async -- Lazy WebCrypto test adapters. */
import { it } from "@effect/vitest";
import { open } from "@rat-king/envelope";
import type * as Defs from "@rat-king/lexicon/defs";
import { Effect, Option, Predicate, Schema } from "effect";
import { HttpClient } from "effect/http";
import { expect } from "vitest";

import { importAgreement } from "../src/identity.ts";
import type { IdentityValue } from "../src/identity.ts";
import { ownIdentity, prepare } from "../src/prepare.ts";
import { document, identity } from "./identity.ts";

type Peer = Defs.DidDocumentValue;

const recipientDid = "did:web:recipient.invalid";

const partsOf = (value: Peer) => [
  value,
  value.authentication,
  value.keyAgreement,
  value.verificationMethod,
  ...value.verificationMethod.flatMap((method) => [
    method,
    method.publicKeyJwk,
  ]),
];

const sealTo = (sender: IdentityValue, peer: Peer) =>
  Effect.gen(function* sealed() {
    const client = yield* prepare({
      endpoint: "https://mailbox.invalid",
      own: yield* ownIdentity(sender),
      peers: [peer],
      serviceDid: "did:web:service.invalid",
    });

    return yield* client.seal(recipientDid, "for the current key");
  }).pipe(
    Effect.scoped,
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("No HTTP expected"))
    )
  );

const readable = (
  sender: IdentityValue,
  recipient: IdentityValue,
  envelope: Defs.EncryptedEnvelopeValue
) =>
  Effect.gen(function* opened() {
    const { crv, kty, x, y } = sender.signing;

    const signingKey = yield* Effect.promise(() =>
      crypto.subtle.importKey(
        "jwk",
        { crv, kty, x, y },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      )
    );

    const payload = yield* open({
      envelope,
      recipientDid: recipient.did,
      recipientKey: yield* importAgreement(recipient),
      recipientKeyId: `${recipient.did}#encryption`,
      resolveSigningKey: () => Effect.succeed(signingKey),
    });

    return new TextDecoder().decode(payload.body);
  }).pipe(Effect.option, Effect.map(Option.isSome));

const pair = Effect.gen(function* pair() {
  const before = yield* identity(recipientDid);

  return {
    after: yield* identity(before.did),
    before,
    sender: yield* identity("did:web:sender.invalid"),
  };
});

it.effect.each(
  Array.from({ length: 16 }, (_, index) => ({
    breaks: index >= 8,
    thawed: index % 8,
  }))
)(
  "a document that can still change is checked again for every reader, however much of it is frozen (part $thawed can change, broken: $breaks)",
  ({ breaks, thawed }) =>
    Effect.gen(function* checkedAgain() {
      const { after, before, sender } = yield* pair;
      const peer = structuredClone(yield* document(before));
      const next = structuredClone(yield* document(after));
      const parts = partsOf(peer);

      for (const [index, part] of parts.entries()) {
        if (index !== thawed) {
          Object.freeze(part);
        }
      }

      const first = yield* sealTo(sender, peer);

      expect(yield* readable(sender, before, first)).toBe(true);

      const target = parts[thawed];
      const source = partsOf(next)[thawed];

      if (target === undefined || source === undefined) {
        throw new Error("Missing document part");
      }

      Object.assign(target, source);

      const encryption = peer.verificationMethod.find(({ id }) =>
        id.endsWith("#encryption")
      );

      const rekeyed =
        encryption?.publicKeyJwk.x === after.agreement.x &&
        encryption.publicKeyJwk.y === after.agreement.y;

      const second = yield* sealTo(sender, peer);

      expect(yield* readable(sender, rekeyed ? after : before, second)).toBe(
        true
      );

      if (breaks) {
        for (const field of Object.keys(target)) {
          Reflect.set(target, field, 7);
        }

        const refused = yield* sealTo(sender, peer).pipe(Effect.flip);

        expect(refused).toMatchObject({ reason: "Mailbox operation failed" });
      }
    })
);

it.effect.prop(
  "a document frozen all the way down is checked for the first reader only, and an invalid one is refused every time",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 })),
    Schema.Literals(["valid", "a broken key list", "an id that is no DID"]),
  ],
  ([again, content]) =>
    Effect.gen(function* checkedOnce() {
      const { before, sender } = yield* pair;
      const peer = structuredClone(yield* document(before));

      const valid = content === "valid";

      if (content === "a broken key list") {
        Reflect.set(peer, "keyAgreement", [7]);
      }

      if (content === "an id that is no DID") {
        Reflect.set(peer, "id", "nobody");
      }

      for (const part of partsOf(peer)) {
        Object.freeze(part);
      }

      let looks = 0;

      const watched = new Proxy(peer, {
        get: (target, field) => {
          looks += 1;

          return Predicate.isString(field) ? target[field] : undefined;
        },
      });

      const attempt = sealTo(sender, watched).pipe(
        Effect.flatMap((envelope) => readable(sender, before, envelope)),
        Effect.orElseSucceed(() => false)
      );

      expect(yield* attempt).toBe(valid);

      const afterFirst = looks;

      expect(afterFirst).toBeGreaterThan(0);

      for (let turn = 0; turn < again; turn += 1) {
        expect(yield* attempt).toBe(valid);
      }

      expect(looks > afterFirst).toBe(!valid);
    }),
  { arbitrary: { runs: 12 } }
);
