/* oxlint-disable typescript/promise-function-async -- WebCrypto key import runs inside a lazy Effect Promise adapter. */
import { canonicalDecode, plaintext } from "@rat-king/envelope/canonical";
import { EnvelopeFailure } from "@rat-king/envelope/failure";
import { openPlaintext } from "@rat-king/envelope/signed";
import type { ResolveSigningKey } from "@rat-king/envelope/signed";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import * as Defs from "@rat-king/lexicon/defs";
import type { PeerDocument } from "@rat-king/mailbox-client";
import { AskFailed, Inbox } from "@rat-king/ratking-client/ratking";
import { Clock, Effect, FileSystem, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { Usage } from "./faults.ts";
import { NotVerified } from "./not-verified.ts";
import { emit, refuse, withField } from "./output.ts";
import type { Report } from "./output.ts";
import { commonFlags, peeking } from "./session.ts";

export const EXPORT_FORMAT = "sh.mschf.ratking.envelopeExport#v1";

export const EnvelopeExport = Schema.Struct({
  admissionSeq: Schema.Int,
  envelope: Defs.EncryptedEnvelope,
  format: Schema.Literal(EXPORT_FORMAT),
  receipt: Defs.Receipt,
});

export type EnvelopeExportValue = typeof EnvelopeExport.Type;

const ExportJson = Schema.fromJsonString(EnvelopeExport);

const PublicJwk = Schema.Struct({
  crv: Schema.Literal("P-256"),
  kid: Schema.String,
  kty: Schema.Literal("EC"),
  x: Schema.String,
  y: Schema.String,
});

const KeyJson = Schema.fromJsonString(PublicJwk);

export const encodeExport = (value: EnvelopeExportValue) =>
  Schema.encodeEffect(ExportJson)(value).pipe(
    Effect.mapError(
      () =>
        new NotVerified({
          check: "Unexportable",
          reason: "The admitted envelope did not encode as JSON",
        })
    )
  );

export const decodeExport = (text: string) =>
  Schema.decodeUnknownEffect(ExportJson)(text).pipe(
    Effect.mapError(
      () =>
        new NotVerified({
          check: "Unreadable",
          reason: `The file is not a ${EXPORT_FORMAT} export from ratking inbox export`,
        })
    )
  );

export const appKeyId = (envelope: Defs.EncryptedEnvelopeValue) =>
  plaintext(envelope)
    ? canonicalDecode(envelope.ciphertext).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.toType(Defs.SignedMessage))
        ),
        Effect.map((signed) => signed.appSignature.keyId),
        Effect.option
      )
    : Effect.succeed(Option.none<string>());

const importVerifyKey = (
  jwk: Pick<typeof PublicJwk.Type, "crv" | "kty" | "x" | "y">
) =>
  cryptoOperation(() =>
    crypto.subtle.importKey(
      "jwk",
      { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    )
  ).pipe(
    Effect.mapError(
      () => new EnvelopeFailure({ reason: "Signing key is not a P-256 key" })
    )
  );

export const jwkResolver =
  (jwk: typeof PublicJwk.Type): ResolveSigningKey =>
  (_did, keyId) =>
    jwk.kid === keyId
      ? importVerifyKey(jwk)
      : Effect.fail(
          new EnvelopeFailure({
            reason: `Key file kid ${jwk.kid} is not the signing key ${keyId}`,
          })
        );

export const documentResolver =
  (document: PeerDocument): ResolveSigningKey =>
  (did, keyId) => {
    const method = document.verificationMethod.find(
      (candidate) => candidate.id === keyId && candidate.controller === did
    );

    return document.id !== did ||
      method === undefined ||
      !document.authentication.includes(keyId)
      ? Effect.fail(
          new EnvelopeFailure({
            reason: `${keyId} is not an authentication key in the DID document of ${did}`,
          })
        )
      : importVerifyKey(method.publicKeyJwk);
  };

export const decodeKey = (text: string) =>
  Schema.decodeUnknownEffect(KeyJson)(text).pipe(
    Effect.mapError(
      () =>
        new NotVerified({
          check: "Unreadable",
          reason:
            "The key file is not a P-256 JWK with kid naming the signing key",
        })
    )
  );

export interface Expected {
  readonly recipient: Option.Option<string>;
  readonly sender: string;
}

const failed = (check: string) => (reason: string) =>
  new NotVerified({ check, reason });

export const verifyEnvelope = Effect.fn("RatkingCli.verifyEnvelope")(
  function* verifyEnvelope(
    envelope: Defs.EncryptedEnvelopeValue,
    expected: Expected,
    resolve: ResolveSigningKey
  ) {
    if (!plaintext(envelope)) {
      return yield* failed("Encrypted")(
        "The envelope is encrypted; envelope verify accepts signed plaintext only"
      );
    }

    const { aad } = envelope;

    if (aad.senderDid !== expected.sender) {
      return yield* failed("SenderMismatch")(
        `senderDid is ${aad.senderDid}, not ${expected.sender}`
      );
    }

    if (
      Option.isSome(expected.recipient) &&
      aad.recipientDid !== expected.recipient.value
    ) {
      return yield* failed("RecipientMismatch")(
        `recipientDid is ${aad.recipientDid}, not ${expected.recipient.value}`
      );
    }

    const payload = yield* openPlaintext(envelope, resolve).pipe(
      Effect.mapError((error) =>
        failed("EnvelopeFailure")(
          Schema.is(EnvelopeFailure)(error)
            ? error.reason
            : "Invalid signing payload"
        )
      )
    );

    const keyId = yield* appKeyId(envelope).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failed("EnvelopeFailure")("Missing application signature")
            ),
          onSome: Effect.succeed,
        })
      )
    );

    const now = yield* Clock.currentTimeMillis;

    const { expiresAt } = payload.aad;

    if (expiresAt !== undefined && Date.parse(expiresAt) <= now) {
      return yield* failed("Expired")(`The envelope expired at ${expiresAt}`);
    }

    const body = yield* Effect.try({
      catch: () => failed("EnvelopeFailure")("Invalid UTF-8 body"),
      try: () =>
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          payload.body
        ),
    });

    return withField(
      {
        body,
        keyId,
        messageId: payload.aad.messageId,
        recipientDid: payload.aad.recipientDid,
        senderDid: payload.aad.senderDid,
      },
      "expiresAt",
      expiresAt
    );
  }
);

type Verified = Effect.Success<ReturnType<typeof verifyEnvelope>>;

const verifiedReport = (verified: Verified): Report => ({
  document: { ...verified, verified: true },
  lines: [
    `🐀 verified ${verified.messageId}`,
    `senderDid: ${verified.senderDid}`,
    `keyId: ${verified.keyId}`,
    `recipientDid: ${verified.recipientDid}`,
    `messageId: ${verified.messageId}`,
    `expiresAt: ${verified.expiresAt ?? "none"}`,
    "",
    verified.body,
  ],
});

const readText = (path: string, what: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(path)),
    Effect.mapError(
      (failure) =>
        new NotVerified({
          check: "Unreadable",
          reason: `Could not read the ${what} ${path}: ${failure.message}`,
        })
    )
  );

const VERIFY = "envelope verify";

export const verifyCommand = Command.make(
  "verify",
  {
    ...commonFlags,
    file: Argument.String("file"),
    key: Flag.String("key").pipe(Flag.optional),
    recipient: Flag.String("recipient").pipe(Flag.optional),
    sender: Flag.String("sender"),
  },
  (args) => {
    const expected = { recipient: args.recipient, sender: args.sender };

    const exported = readText(args.file, "export").pipe(
      Effect.flatMap(decodeExport)
    );

    if (Option.isSome(args.key)) {
      const keyPath = args.key.value;

      return Effect.gen(function* offline() {
        const { envelope } = yield* exported;

        const jwk = yield* readText(keyPath, "key file").pipe(
          Effect.flatMap(decodeKey)
        );

        return verifiedReport(
          yield* verifyEnvelope(envelope, expected, jwkResolver(jwk))
        );
      }).pipe(
        Effect.matchEffect({
          onFailure: (fault) =>
            refuse(
              args.json,
              VERIFY,
              { as: Option.getOrElse(args.as, () => "<name>") },
              fault
            ),
          onSuccess: (report) => emit(args.json, VERIFY, report),
        })
      );
    }

    return peeking(VERIFY, args, () =>
      Effect.gen(function* online() {
        const { envelope } = yield* exported;

        const inbox = yield* Inbox;

        const resolve: ResolveSigningKey = (did, keyId) =>
          inbox.peerDocument(did).pipe(
            Effect.mapError(
              (refusal) => new EnvelopeFailure({ reason: refusal.reason })
            ),
            Effect.flatMap((document) => documentResolver(document)(did, keyId))
          );

        return verifiedReport(
          yield* verifyEnvelope(envelope, expected, resolve)
        );
      })
    );
  }
).pipe(
  Command.withDescription(
    "Verify a signed plaintext envelope exported by ratking inbox export: sender DID, optional recipient DID, an application signature by a key under the sender DID, and expiry. Resolves the key through the mailbox directory with --as, or offline from a public JWK with --key. Exits non-zero naming the failed check."
  )
);

export const envelopeCommand = Command.make("envelope").pipe(
  Command.withDescription(
    "Work with exported Rat King envelopes. verify proves who sent one."
  ),
  Command.withSubcommands([verifyCommand])
);

const unwritable = (failure: { readonly message: string }) =>
  new NotVerified({
    check: "Unwritable",
    reason: `Could not write the export: ${failure.message}`,
  });

const writePrivate = Effect.fn("RatkingCli.writePrivate")(
  function* writePrivate(path: string, text: string) {
    const fs = yield* FileSystem.FileSystem;

    const staging = `${path}.${process.pid}.partial`;

    yield* fs
      .writeFileString(staging, text, { flag: "wx", mode: 0o600 })
      .pipe(Effect.mapError(unwritable));

    yield* fs.link(staging, path).pipe(
      Effect.catchReason("PlatformError", "AlreadyExists", () =>
        Effect.fail(
          new NotVerified({
            check: "OutExists",
            reason: `${path} already exists; the export never overwrites a file`,
          })
        )
      ),
      Effect.mapError((failure) =>
        Schema.is(NotVerified)(failure) ? failure : unwritable(failure)
      ),
      Effect.ensuring(fs.remove(staging).pipe(Effect.ignore))
    );
  }
);

export const exportCommand = Command.make(
  "export",
  {
    ...commonFlags,
    messageId: Flag.String("message-id"),
    out: Flag.String("out").pipe(Flag.optional),
    sender: Flag.String("sender").pipe(Flag.optional),
  },
  (args) =>
    peeking("inbox export", args, (me) =>
      Effect.gen(function* exportAdmitted() {
        const inbox = yield* Inbox;

        const admitted = yield* inbox.admitted(args.messageId);

        const rows = Option.match(args.sender, {
          onNone: () => admitted,
          onSome: (sender) =>
            admitted.filter((row) => row.envelope.aad.senderDid === sender),
        });

        const [row, ...others] = rows;

        if (row === undefined) {
          return yield* new AskFailed({
            code: "NoSuchMessage",
            reason: `No admitted message ${args.messageId}${Option.isSome(args.sender) ? ` from ${args.sender.value}` : ""} in the ${me.name} mailbox`,
          });
        }

        if (others.length > 0) {
          const senders = rows.map(({ envelope }) => envelope.aad.senderDid);

          return yield* new Usage({
            accepted: `--sender naming one of ${senders.join(", ")}`,
            fix: `ratking inbox export --message-id ${args.messageId} --sender <did>`,
            reason: `${args.messageId} was admitted from ${rows.length} senders`,
          });
        }

        const { aad } = row.envelope;

        const keyId = yield* appKeyId(row.envelope);

        const text = yield* encodeExport({
          admissionSeq: row.admissionSeq,
          envelope: row.envelope,
          format: EXPORT_FORMAT,
          receipt: row.receipt,
        });

        if (Option.isSome(args.out)) {
          yield* writePrivate(args.out.value, text);
        }

        const encrypted = !plaintext(row.envelope);

        return {
          document: withField(
            withField(
              {
                admissionSeq: row.admissionSeq,
                encrypted,
                messageId: aad.messageId,
                recipientDid: aad.recipientDid,
                senderDid: aad.senderDid,
              },
              "keyId",
              Option.getOrUndefined(keyId)
            ),
            "out",
            Option.getOrUndefined(args.out)
          ),
          lines: [
            `🐀 export ${aad.messageId} · admission ${row.admissionSeq}`,
            `senderDid: ${aad.senderDid}`,
            `keyId: ${Option.getOrElse(keyId, () => (encrypted ? "sealed inside the encrypted envelope" : "unreadable"))}`,
            `recipientDid: ${aad.recipientDid}`,
            Option.match(args.out, {
              onNone: () => "Not written; pass --out <file> to save it",
              onSome: (out) => `Wrote ${out} (mode 0600)`,
            }),
          ],
        } satisfies Report;
      })
    )
).pipe(
  Command.withDescription(
    "Export one admitted envelope and its receipt, exactly as the mailbox holds it, by full message ID. Read state does not matter. Prints senderDid and keyId; --out writes a 0600 file for ratking envelope verify. Peeks; acks nothing."
  )
);
