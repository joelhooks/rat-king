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
  peopleFor,
  quietAttention,
  seeded,
  socketLayer,
} from "./fixture.ts";
import type { Mail, People } from "./fixture.ts";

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

const boundaryText = Effect.fn("Test.boundaryText")(function* boundaryText<
  E,
  R,
>(program: Effect.Effect<void, E, R>) {
  const output = captured();
  const previous = process.exitCode;
  process.exitCode = undefined;

  try {
    yield* program.pipe(Effect.provideService(Console.Console, output.console));

    return {
      status: process.exitCode ?? 0,
      stdout: output.stdout.join("\n"),
    };
  } finally {
    process.exitCode = previous;
  }
});

const boundary = Effect.fn("Test.boundary")(function* boundary<E, R>(
  program: Effect.Effect<void, E, R>
) {
  const { status, stdout } = yield* boundaryText(program);

  return { outcome: yield* Schema.decodeEffect(Outcome)(stdout), status };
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

const TAMPER_REASONS = new Set([
  "Missing application signature",
  "Invalid application signature",
  "Wrong signature domain",
  "Invalid CBOR",
  "Invalid signing payload",
  "Inner metadata mismatch",
  "Unauthorized signing key",
]);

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
      expect(result.outcome.body).toBeUndefined();
      expect(result.outcome.error?.tag).toBe("EnvelopeFailure");
      const why = result.outcome.error?.why ?? "";

      expect(
        TAMPER_REASONS.has(why) || why.startsWith("Key file kid "),
        why
      ).toBe(true);
    }),
  { arbitrary: { runs: 200 }, timeout: 120_000 }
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

interface World {
  readonly mails: readonly Mail[];
  readonly peerDocument?: Defs.DidDocumentValue;
  readonly pin: boolean;
}

const served = (document: Defs.DidDocumentValue) =>
  Schema.encodeEffect(Defs.DidDocument)(document).pipe(
    Effect.map((wire) => ({ body: { document: wire }, status: 200 })),
    Effect.orDie
  );

const mailboxWorld = Effect.fn("Test.mailboxWorld")(function* mailboxWorld(
  who: People,
  world: World
) {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs.makeTempDirectoryScoped();

  const fake = fakeMailbox(world.mails, undefined, quietAttention(), {
    peers: (did) => {
      if (did === who.tester.did) {
        return served(who.testerDocument);
      }

      return world.peerDocument === undefined || did !== who.peer.did
        ? Effect.succeed({
            body: { error: "DocumentNotFound", message: "No document" },
            status: 404,
          })
        : served(world.peerDocument);
    },
  });

  const wiring = harness(state, fake.http, [], {
    secrets: seeded(who),
  }).pipe(Layer.provideMerge(socketLayer));

  if (world.pin) {
    yield* Directory.use((directory) =>
      directory.record("peer", who.peerDocument)
    ).pipe(Effect.provide(wiring));
  }

  const as = (args: readonly string[]) =>
    runRatking([...args, "--as", "tester"]).pipe(
      Effect.provideService(Wiring, wiring)
    );

  return { as, state };
});

const peerMail = (who: People) => mail(who, 7, "acked", { body: "card go" });

const exportAndVerify = Effect.fn("Test.exportAndVerify")(
  function* exportAndVerify(who: People, world: Omit<World, "mails">) {
    const entry = yield* peerMail(who);
    const id = entry.event.envelope.aad.messageId;

    const { as, state } = yield* mailboxWorld(who, {
      ...world,
      mails: [entry],
    });

    const out = `${state}/card.json`;

    const exported = yield* boundary(
      as(["inbox", "export", "--message-id", id, "--out", out, "--json"])
    );

    const verified = yield* boundary(
      as([
        "envelope",
        "verify",
        out,
        "--sender",
        who.peer.did,
        "--recipient",
        who.tester.did,
        "--json",
      ])
    );

    return { exported, id, out, verified };
  }
);

it.live(
  "inbox export saves an acked admission at 0600 that verifies against the sender's directory key",
  () =>
    Effect.gen(function* exportThenVerify() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;

      const { exported, id, out, verified } = yield* exportAndVerify(who, {
        peerDocument: who.peerDocument,
        pin: true,
      });

      expect(exported.status).toBe(0);
      expect(exported.outcome).toMatchObject({
        keyId: `${who.peer.did}#atproto`,
        messageId: id,
        ok: true,
        out,
        senderDid: who.peer.did,
      });
      expect(((yield* fs.stat(out)).mode % 0o1000).toString(8)).toBe("600");

      expect(verified.status).toBe(0);
      expect(verified.outcome.ok).toBe(true);
      expect(verified.outcome.keyId).toBe(`${who.peer.did}#atproto`);
      expect(verified.outcome.body).toContain("card go");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

it.live(
  "a sender with no DID document in the mailbox refuses verification",
  () =>
    Effect.gen(function* missingDocument() {
      const who = yield* people;

      const { verified } = yield* exportAndVerify(who, { pin: false });

      expect(verified.status).toBe(2);
      expect(verified.outcome.error?.tag).toBe("EnvelopeFailure");
      expect(
        verified.outcome.error?.why.startsWith(
          `No verifiable DID document for ${who.peer.did}: `
        )
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

it.live(
  "a mailbox document that conflicts with the pinned one refuses verification",
  () =>
    Effect.gen(function* conflictingDocument() {
      const who = yield* people;
      const impostor = yield* peopleFor(who.tester.did);

      const { verified } = yield* exportAndVerify(who, {
        peerDocument: impostor.peerDocument,
        pin: true,
      });

      expect(verified.status).toBe(2);
      expect(verified.outcome.error).toMatchObject({
        tag: "EnvelopeFailure",
        why: `No verifiable DID document for ${who.peer.did}: Peer directory conflict; retained trusted document`,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

const foreignController = (document: Defs.DidDocumentValue, other: string) => ({
  ...document,
  verificationMethod: document.verificationMethod.map((method) => ({
    ...method,
    controller: other,
  })),
});

const noAuthentication = (document: Defs.DidDocumentValue) => ({
  ...document,
  authentication: [],
});

for (const [flaw, mutate] of [
  ["a foreign controller", foreignController],
  ["no authentication entry", noAuthentication],
] as const) {
  it.live(
    `a signing method with ${flaw} refuses verification`,
    () =>
      Effect.gen(function* unauthorizedMethod() {
        const who = yield* people;

        const peerDocument = yield* Schema.decodeUnknownEffect(
          Schema.toType(Defs.DidDocument)
        )(mutate(who.peerDocument, who.other.did));

        const { exported, verified } = yield* exportAndVerify(who, {
          peerDocument,
          pin: false,
        });

        expect(exported.status).toBe(0);
        expect(verified.status).toBe(2);
        expect(verified.outcome.error).toMatchObject({
          tag: "EnvelopeFailure",
          why: `${who.peer.did}#atproto is not an authentication key in the DID document of ${who.peer.did}`,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 }
  );
}

it.live("a --key whose kid is not the envelope keyId refuses", () =>
  Effect.gen(function* otherKid() {
    const key = yield* signer;
    const envelope = yield* signedPlaintext(key.privateKey, payloadOf("go"));

    refusedWith(
      yield* verifyOffline(envelope, { ...key.jwk, kid: `${SENDER}#rotated` }, [
        "--sender",
        SENDER,
      ]),
      "EnvelopeFailure",
      `Key file kid ${SENDER}#rotated is not the signing key ${KEY_ID}`
    );
  })
);

const SignerJwk = Schema.Struct({
  crv: Schema.String,
  d: Schema.String,
  kty: Schema.String,
  x: Schema.String,
  y: Schema.String,
});

const sameIdFromOther = Effect.fn("Test.sameIdFromOther")(
  function* sameIdFromOther(who: People, entry: Mail) {
    const jwk = yield* Schema.decodeUnknownEffect(SignerJwk)(who.other.signing);

    const signingKey = yield* cryptoOperation(() =>
      crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"]
      )
    );

    const payload = yield* Schema.decodeUnknownEffect(
      Schema.toType(Defs.SigningPayload)
    )({
      aad: {
        messageId: entry.event.envelope.aad.messageId,
        recipientDid: who.tester.did,
        recipientKeyId: `${who.tester.did}#encryption`,
        senderDid: who.other.did,
      },
      body: new TextEncoder().encode("{}"),
      suite: plaintextSuite,
      version: 1,
    });

    const envelope = yield* seal({
      payload,
      recipientKeyId: `${who.tester.did}#encryption`,
      signingKey,
      signingKeyId: `${who.other.did}#atproto`,
    });

    const event = yield* Schema.decodeUnknownEffect(
      Schema.toType(Defs.MessageEvent)
    )({
      $type: "sh.mschf.ratking.defs#messageEvent",
      envelope,
      receipt: {
        message: {
          messageId: envelope.aad.messageId,
          senderDid: envelope.aad.senderDid,
        },
        recipientDid: who.tester.did,
        seq: 8,
        state: "accepted",
      },
      seq: 8,
    });

    return { event, state: "accepted" } satisfies Mail;
  }
);

it.live(
  "an ID admitted from two senders needs --sender to export",
  () =>
    Effect.gen(function* sharedId() {
      const who = yield* people;
      const entry = yield* peerMail(who);
      const id = entry.event.envelope.aad.messageId;
      const twin = yield* sameIdFromOther(who, entry);

      const { as } = yield* mailboxWorld(who, {
        mails: [entry, twin],
        pin: false,
      });

      const ambiguous = yield* boundary(
        as(["inbox", "export", "--message-id", id, "--json"])
      );

      expect(ambiguous.status).toBe(2);
      expect(ambiguous.outcome.error).toMatchObject({
        tag: "Usage",
        why: `${id} was admitted from 2 senders`,
      });

      const picked = yield* boundary(
        as([
          "inbox",
          "export",
          "--message-id",
          id,
          "--sender",
          who.other.did,
          "--json",
        ])
      );

      expect(picked.status).toBe(0);
      expect(picked.outcome).toMatchObject({
        keyId: `${who.other.did}#atproto`,
        senderDid: who.other.did,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

it.live(
  "export without --out writes nothing and prints senderDid and keyId",
  () =>
    Effect.gen(function* printOnly() {
      const who = yield* people;
      const entry = yield* peerMail(who);

      const { as } = yield* mailboxWorld(who, {
        mails: [entry],
        pin: false,
      });

      const printed = yield* boundaryText(
        as([
          "inbox",
          "export",
          "--message-id",
          entry.event.envelope.aad.messageId,
        ])
      );

      expect(printed.status).toBe(0);
      expect(printed.stdout).toContain(`senderDid: ${who.peer.did}`);
      expect(printed.stdout).toContain(`keyId: ${who.peer.did}#atproto`);
      expect(printed.stdout).toContain(
        "Not written; pass --out <file> to save it"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);

it.live(
  "export refuses an existing --out and leaves it untouched",
  () =>
    Effect.gen(function* noClobber() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;
      const entry = yield* peerMail(who);

      const { as, state } = yield* mailboxWorld(who, {
        mails: [entry],
        pin: false,
      });

      const exports = `${state}/exports`;
      const out = `${exports}/card.json`;

      yield* fs.makeDirectory(exports);
      yield* fs.writeFileString(out, "keep");

      const refused = yield* boundary(
        as([
          "inbox",
          "export",
          "--message-id",
          entry.event.envelope.aad.messageId,
          "--out",
          out,
          "--json",
        ])
      );

      expect(refused.status).toBe(2);
      expect(refused.outcome.error).toMatchObject({
        tag: "OutExists",
        why: `${out} already exists; the export never overwrites a file`,
      });
      expect(yield* fs.readFileString(out)).toBe("keep");
      expect(yield* fs.readDirectory(exports)).toEqual(["card.json"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 30_000 }
);
