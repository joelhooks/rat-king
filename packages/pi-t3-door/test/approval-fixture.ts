/* oxlint-disable typescript/promise-function-async -- Effect wraps fixture WebCrypto. */
import { hpke, seal } from "@rat-king/envelope";
import { plaintextSuite } from "@rat-king/envelope/canonical";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import * as Defs from "@rat-king/lexicon/defs";
import { Effect, Schema } from "effect";

export const deskDid = "did:web:desk.example.invalid";

export const phoneDid = "did:web:phone.example.invalid";

export const replyId = "3aaaaaaaaaaab";

const key = (pair: CryptoKeyPair) =>
  cryptoOperation(() => crypto.subtle.exportKey("jwk", pair.publicKey));

export const party = Effect.fn("Test.approvalParty")(function* party(
  did: string
) {
  const signing = yield* cryptoOperation(() =>
    crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])
  );

  const agreement = yield* cryptoOperation(() => hpke.kem.generateKeyPair());
  const signingId = `${did}#atproto`;
  const agreementId = `${did}#encryption`;

  const document = yield* Schema.decodeUnknownEffect(Defs.DidDocument)({
    authentication: [signingId],
    id: did,
    keyAgreement: [agreementId],
    verificationMethod: [
      { controller: did, id: signingId, publicKeyJwk: yield* key(signing) },
      { controller: did, id: agreementId, publicKeyJwk: yield* key(agreement) },
    ],
  });

  return { agreement, document, signing, signingId };
});

export const signYes = Effect.fn("Test.signYes")(function* signYes(
  phone: Effect.Success<ReturnType<typeof party>>,
  askId: string,
  id: string = replyId
) {
  const recipientKeyId = `${deskDid}#encryption`;

  const payload = yield* Schema.decodeUnknownEffect(Defs.SigningPayload)({
    aad: {
      messageId: id,
      recipientDid: deskDid,
      recipientKeyId,
      senderDid: phoneDid,
    },
    body: { $bytes: "eWVz" },
    replyTo: { messageId: askId, senderDid: deskDid },
    suite: plaintextSuite,
    version: 1,
  });

  return yield* seal({
    payload,
    recipientKeyId,
    signingKey: phone.signing.privateKey,
    signingKeyId: phone.signingId,
  });
});
