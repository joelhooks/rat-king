/* oxlint-disable typescript/promise-function-async -- Lazy WebCrypto test adapters. */
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  cryptoOperation,
  hpke,
  plaintextSuite,
  seal,
  sign,
  suite,
} from "@rat-king/envelope";
import {
  canonical,
  plaintextEnc,
  signingBytes,
} from "@rat-king/envelope/canonical";
import * as Defs from "@rat-king/lexicon/defs";
import { Directory } from "@rat-king/ratking-client/directory";
import { Console, Effect, FileSystem, Layer, Schema } from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { encodeExport, EXPORT_FORMAT } from "../src/envelope.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import {
  captured,
  fakeMailbox,
  mail,
  people,
  quietAttention,
  seeded,
  socketLayer,
} from "./fixture.ts";

const SENDER = "did:web:switchboard.example.invalid";

const RECIPIENT = "did:web:front-desk.example.invalid";

const KEY_ID = `${SENDER}#atproto`;

const MESSAGE_ID = "3m7x2ka4xv22a";

const Outcome = Schema.fromJsonString(
  Schema.Struct({
    body: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(
      Schema.Struct({ tag: Schema.String, why: Schema.String })
    ),
    expiresAt: Schema.optionalKey(Schema.String),
    keyId: Schema.optionalKey(Schema.String),
    messageId: Schema.optionalKey(Schema.String),
    ok: Schema.Boolean,
    out: Schema.optionalKey(Schema.String),
    recipientDid: Schema.optionalKey(Schema.String),
    senderDid: Schema.optionalKey(Schema.String),
    verified: Schema.optionalKey(Schema.Boolean),
  })
);

interface KeyFile {
  readonly crv: string | undefined;
  readonly kid: string;
  readonly kty: string | undefined;
  readonly x: string | undefined;
  readonly y: string | undefined;
}

const KeyPair = Schema.Struct({
  privateKey: Schema.instanceOf(CryptoKey),
  publicKey: Schema.instanceOf(CryptoKey),
});

const signer = Effect.gen(function* makeSigner() {
  const pair = yield* Schema.decodeUnknownEffect(KeyPair)(
    yield* cryptoOperation(() =>
      crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ])
    )
  );

  const jwk = yield* cryptoOperation(() =>
    crypto.subtle.exportKey("jwk", pair.publicKey)
  );

  return {
    jwk: { crv: jwk.crv, kid: KEY_ID, kty: jwk.kty, x: jwk.x, y: jwk.y },
    privateKey: pair.privateKey,
  };
});

const payloadOf = (body: string, expiresAt = "2099-01-01T00:00:00Z") =>
  Schema.decodeUnknownSync(Schema.toType(Defs.SigningPayload))({
    aad: {
      expiresAt,
      messageId: MESSAGE_ID,
      recipientDid: RECIPIENT,
      recipientKeyId: `${RECIPIENT}#encryption`,
      senderDid: SENDER,
    },
    body: new TextEncoder().encode(body),
    suite: plaintextSuite,
    version: 1,
  });

const signedPlaintext = (
  privateKey: CryptoKey,
  payload: Defs.SigningPayloadValue
) =>
  seal({
    payload,
    recipientKeyId: `${RECIPIENT}#encryption`,
    signingKey: privateKey,
    signingKeyId: KEY_ID,
  });

const signedBy = Effect.fn("Test.signedBy")(function* signedBy(
  privateKey: CryptoKey,
  payload: Defs.SigningPayloadValue,
  keyId: string
) {
  const bytes = signingBytes(payload);

  const signature = yield* sign(privateKey, bytes);

  return yield* Schema.decodeUnknownEffect(
    Schema.toType(Defs.EncryptedEnvelope)
  )({
    aad: payload.aad,
    ciphertext: canonical({
      appSignature: { algorithm: "ES256", keyId, signature },
      canonicalSigningBytes: bytes,
    }),
    enc: plaintextEnc(),
    suite: plaintextSuite,
    version: 1,
  });
});

const boundary = Effect.fn("Test.boundary")(function* boundary<E, R>(
  program: Effect.Effect<void, E, R>
) {
  const output = captured();
  const previous = process.exitCode;
  process.exitCode = undefined;

  try {
    yield* program.pipe(Effect.provideService(Console.Console, output.console));

    return {
      outcome: yield* Schema.decodeEffect(Outcome)(output.stdout.join("\n")),
      status: process.exitCode ?? 0,
    };
  } finally {
    process.exitCode = previous;
  }
});

const verifyOffline = Effect.fn("Test.verifyOffline")(
  function* verifyOffline(
    envelope: Defs.EncryptedEnvelopeValue,
    jwk: KeyFile,
    flags: readonly string[]
  ) {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();

    const text = yield* encodeExport({
      admissionSeq: 1,
      envelope,
      format: EXPORT_FORMAT,
      receipt: yield* Schema.decodeUnknownEffect(Schema.toType(Defs.Receipt))({
        message: {
          messageId: envelope.aad.messageId,
          senderDid: envelope.aad.senderDid,
        },
        recipientDid: envelope.aad.recipientDid,
        seq: 1,
        state: "acked",
      }),
    });

    yield* fs.writeFileString(`${dir}/export.json`, text);
    yield* fs.writeFileString(`${dir}/key.json`, JSON.stringify(jwk));

    return yield* boundary(
      runRatking([
        "envelope",
        "verify",
        `${dir}/export.json`,
        "--key",
        `${dir}/key.json`,
        "--json",
        ...flags,
      ])
    );
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);

const refusedWith = (
  result: Effect.Success<ReturnType<typeof verifyOffline>>,
  tag: string,
  why: string
) => {
  expect(result.status).toBe(2);
  expect(result.outcome.ok).toBe(false);
  expect(result.outcome.error).toEqual({
    ...result.outcome.error,
    tag,
    why,
  });
};

it.live.prop(
  "a signed plaintext envelope verifies offline and yields its exact signed body and identity",
  [
    Schema.String.check(
      Schema.makeFilter(
        (text) =>
          new TextDecoder().decode(new TextEncoder().encode(text)) === text,
        {
          expected: "well-formed UTF-16",
        }
      )
    ),
  ],
  ([body]) =>
    Effect.gen(function* roundTrip() {
      const key = yield* signer;
      const envelope = yield* signedPlaintext(key.privateKey, payloadOf(body));

      const result = yield* verifyOffline(envelope, key.jwk, [
        "--sender",
        SENDER,
        "--recipient",
        RECIPIENT,
      ]);

      expect(result.status).toBe(0);
      expect(result.outcome).toEqual({
        body,
        expiresAt: "2099-01-01T00:00:00Z",
        keyId: KEY_ID,
        messageId: MESSAGE_ID,
        ok: true,
        recipientDid: RECIPIENT,
        senderDid: SENDER,
        verified: true,
      });
    }),
  { arbitrary: { runs: 25 }, timeout: 60_000 }
);

it.live.prop(
  "changing any byte of the signed message refuses verification",
  [
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 1 })),
  ],
  ([offset, delta]) =>
    Effect.gen(function* tampered() {
      const key = yield* signer;
      const envelope = yield* signedPlaintext(key.privateKey, payloadOf("go"));
      const index = offset % envelope.ciphertext.length;

      const ciphertext = Uint8Array.from(envelope.ciphertext, (byte, at) =>
        at === index ? (byte + delta) % 256 : byte
      );

      const result = yield* verifyOffline(
        { ...envelope, ciphertext },
        key.jwk,
        ["--sender", SENDER]
      );

      expect(result.status).toBe(2);
      expect(result.outcome.ok).toBe(false);
      expect(result.outcome.body).toBeUndefined();
    }),
  { arbitrary: { runs: 40 }, timeout: 60_000 }
);

it.live("a different --sender refuses with SenderMismatch", () =>
  Effect.gen(function* wrongSender() {
    const key = yield* signer;
    const envelope = yield* signedPlaintext(key.privateKey, payloadOf("go"));

    refusedWith(
      yield* verifyOffline(envelope, key.jwk, [
        "--sender",
        "did:web:impostor.example.invalid",
      ]),
      "SenderMismatch",
      `senderDid is ${SENDER}, not did:web:impostor.example.invalid`
    );
  })
);

it.live("a different --recipient refuses with RecipientMismatch", () =>
  Effect.gen(function* wrongRecipient() {
    const key = yield* signer;
    const envelope = yield* signedPlaintext(key.privateKey, payloadOf("go"));

    refusedWith(
      yield* verifyOffline(envelope, key.jwk, [
        "--sender",
        SENDER,
        "--recipient",
        "did:web:someone-else.example.invalid",
      ]),
      "RecipientMismatch",
      `recipientDid is ${RECIPIENT}, not did:web:someone-else.example.invalid`
    );
  })
);

it.live("a signing key outside the sender DID refuses", () =>
  Effect.gen(function* foreignKey() {
    const key = yield* signer;
    const foreign = "did:web:impostor.example.invalid#atproto";

    const envelope = yield* signedBy(key.privateKey, payloadOf("go"), foreign);

    refusedWith(
      yield* verifyOffline(envelope, { ...key.jwk, kid: foreign }, [
        "--sender",
        SENDER,
      ]),
      "EnvelopeFailure",
      "Unauthorized signing key"
    );
  })
);

it.live("an expired envelope refuses with Expired", () =>
  Effect.gen(function* expired() {
    const key = yield* signer;

    const envelope = yield* signedPlaintext(
      key.privateKey,
      payloadOf("go", "2001-01-01T00:00:00Z")
    );

    refusedWith(
      yield* verifyOffline(envelope, key.jwk, ["--sender", SENDER]),
      "Expired",
      "The envelope expired at 2001-01-01T00:00:00Z"
    );
  })
);

it.live("an encrypted envelope refuses with Encrypted", () =>
  Effect.gen(function* encrypted() {
    const key = yield* signer;
    const recipient = yield* cryptoOperation(() => hpke.kem.generateKeyPair());

    const envelope = yield* seal({
      payload: { ...payloadOf("go"), suite },
      recipientKey: recipient.publicKey,
      recipientKeyId: `${RECIPIENT}#encryption`,
      signingKey: key.privateKey,
      signingKeyId: KEY_ID,
    });

    refusedWith(
      yield* verifyOffline(envelope, key.jwk, ["--sender", SENDER]),
      "Encrypted",
      "The envelope is encrypted; envelope verify accepts signed plaintext only"
    );
  })
);

it.live(
  "inbox export saves an acked admission at 0600 that verifies against the sender's directory key",
  () =>
    Effect.gen(function* exportThenVerify() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const who = yield* people;

      const entry = yield* mail(who, 7, "acked", { body: "card go" });
      const id = entry.event.envelope.aad.messageId;

      const peerDocument = yield* Schema.encodeEffect(Defs.DidDocument)(
        who.peerDocument
      );

      const fake = fakeMailbox([entry], undefined, quietAttention(), {
        peers: () =>
          Effect.succeed({ body: { document: peerDocument }, status: 200 }),
      });

      const wiring = harness(state, fake.http, [], {
        secrets: seeded(who),
      }).pipe(Layer.provideMerge(socketLayer));

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const out = `${state}/card.json`;

      const exported = yield* boundary(
        runRatking([
          "inbox",
          "export",
          "--message-id",
          id,
          "--out",
          out,
          "--as",
          "tester",
          "--json",
        ]).pipe(Effect.provideService(Wiring, wiring))
      );

      expect(exported.status).toBe(0);
      expect(exported.outcome).toMatchObject({
        keyId: `${who.peer.did}#atproto`,
        messageId: id,
        ok: true,
        out,
        senderDid: who.peer.did,
      });
      expect(((yield* fs.stat(out)).mode % 0o1000).toString(8)).toBe("600");

      const verified = yield* boundary(
        runRatking([
          "envelope",
          "verify",
          out,
          "--sender",
          who.peer.did,
          "--recipient",
          who.tester.did,
          "--as",
          "tester",
          "--json",
        ]).pipe(Effect.provideService(Wiring, wiring))
      );

      expect(verified.status).toBe(0);
      expect(verified.outcome.ok).toBe(true);
      expect(verified.outcome.keyId).toBe(`${who.peer.did}#atproto`);
      expect(verified.outcome.body).toContain("card go");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);
