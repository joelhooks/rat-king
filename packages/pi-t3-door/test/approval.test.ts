/* oxlint-disable typescript/promise-function-async -- Effect wraps fixture WebCrypto and worker seams. */
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { hpke, openCiphertext, seal } from "@rat-king/envelope";
import {
  canonical,
  plaintext,
  plaintextSuite,
} from "@rat-king/envelope/canonical";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import * as Defs from "@rat-king/lexicon/defs";
import * as Admission from "@rat-king/lexicon/mailbox.getAdmission";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { Bytes } from "@rat-king/lexicon/runtime";
import type { Transport } from "@rat-king/lexicon/transport";
import { Clock, DateTime, Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import { approvalMail } from "../src/approval-mail.ts";
import { approval } from "../src/approval.ts";
import { Request } from "../src/contract.ts";
import { makeChallenge } from "../src/countersign.ts";
import { hashMessage } from "../src/host.ts";
import { openLedger } from "../src/ledger.ts";
import { callDoor, serveDoor } from "../src/socket.ts";

const deskDid = "did:web:desk.example.invalid";

const phoneDid = "did:web:phone.example.invalid";

const replyId = "3aaaaaaaaaaab";

const response = <A>(body: A) => ({ body, kind: "json" as const, status: 200 });

const encodePeer = Schema.encodeSync(Peer.Output);

const encodeSend = Schema.encodeSync(Send.Output);

const decodeSend = Schema.decodeUnknownSync(Send.Input);

const decodeReceipt = Schema.decodeUnknownSync(Defs.Receipt);

const encodeBytes = Schema.encodeSync(Bytes);

const key = (pair: CryptoKeyPair) =>
  cryptoOperation(() => crypto.subtle.exportKey("jwk", pair.publicKey));

const party = Effect.fn("Test.approvalParty")(function* party(did: string) {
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

it.effect.prop(
  "admitted approval survives a missing append, but cannot be substituted or used twice",
  [Schema.Literals(["customer-data", "no-customer-data"])],
  ([privacy]) =>
    Effect.gen(function* roundTrip() {
      const desk = yield* party(deskDid);
      const phone = yield* party(phoneDid);
      const now = yield* Clock.currentTimeMillis;
      const timestamp = DateTime.formatIso(DateTime.makeUnsafe(now));
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "approval-wire-",
      });

      const inbound = {
        createdAt: timestamp,
        id: "t3-id",
        kind: "root" as const,
        runId: "run",
        text: "yes",
        threadId: "thread",
      };

      const ledger = yield* Effect.acquireRelease(
        Effect.sync(() =>
          openLedger({
            piSessionId: "pi",
            stateDir: directory,
            threadId: inbound.threadId,
          })
        ),
        (opened) => Effect.sync(opened.close)
      );

      const mail = new Map<string, Defs.EncryptedEnvelopeValue>();
      const sends: Uint8Array[] = [];
      let unavailable: string | undefined;
      const missing = { body: "missing", kind: "text" as const, status: 404 };

      const transport: Transport["Service"] = {
        request: (request) =>
          Effect.sync(() => {
            if (request.nsid === Peer.Method.nsid) {
              const document =
                request.params?.did === phoneDid
                  ? phone.document
                  : desk.document;

              return response(
                encodePeer({
                  directory: "projected",
                  document,
                })
              );
            }

            if (request.nsid === Send.Method.nsid) {
              const { envelope } = decodeSend(request.input);
              mail.set(envelope.aad.messageId, envelope);
              sends.push(canonical(envelope));

              const receipt = {
                message: {
                  messageId: envelope.aad.messageId,
                  senderDid: envelope.aad.senderDid,
                },
                recipientDid: envelope.aad.recipientDid,
                recordedAt: timestamp,
                seq: 1,
                state: "accepted",
              };

              return response(
                encodeSend({
                  receipt: decodeReceipt(receipt),
                })
              );
            }

            const id = request.params?.messageId;

            const envelope = Schema.is(Schema.String)(id)
              ? mail.get(id)
              : undefined;

            if (
              request.nsid !== Admission.Method.nsid ||
              id === unavailable ||
              envelope === undefined ||
              request.params?.senderDid !== envelope.aad.senderDid ||
              request.params.recipientDid !== envelope.aad.recipientDid
            ) {
              return missing;
            }

            const admittedAt = DateTime.formatIso(
              DateTime.makeUnsafe(now + 100)
            );

            return response({
              admittedAt,
              envelopeBytes: encodeBytes(canonical(envelope)),
            });
          }),
      };

      const approvals = approvalMail(transport, {
        deskDid,
        deskName: "desk",
        phonePin: phone.document,
        signer: desk.signing.privateKey,
        signingKeyId: desk.signingId,
      });

      const entries: unknown[] = [];

      const connect = () =>
        approval(ledger.countersign, "pi", approvals, {
          append: (proof) => {
            entries.push(proof);
          },
          list: () => entries,
        });

      const door = connect();
      const action = "Refund Alice $49";
      ledger.queue(inbound);
      ledger.acknowledge(inbound.id, "pi-entry");

      expect(
        (yield* Effect.flip(door.use(inbound.id, action, "pi-entry"))).reason
      ).toBe("message");
      const askId = yield* door.start(inbound.id, action, privacy);
      expect(yield* door.start(inbound.id, action, privacy)).toBe(askId);
      expect(sends).toStrictEqual([sends[0], sends[0]]);

      const pending = ledger.countersign.pendingBy("ask", askId);

      if (pending === undefined) {
        throw new Error("Missing synthetic ask");
      }

      expect(plaintext(pending.envelope)).toBe(privacy === "no-customer-data");

      if (pending.witness !== undefined) {
        expect(
          yield* openCiphertext(phone.agreement.privateKey, pending.envelope)
        ).toEqual(pending.witness.inner);
        const second = { ...inbound, id: "other-id" };
        ledger.queue(second);
        ledger.acknowledge(second.id, "other-entry");
        const challenge = yield* makeChallenge(second, action, now);

        const attempt = yield* approvals.prepare(
          challenge,
          privacy,
          yield* approvals.authority
        );

        expect(
          (yield* Effect.flip(
            ledger.countersign.reserve({ ...attempt, witness: pending.witness })
          )).reason
        ).toBe("replayed");
      }

      const recipientKeyId = `${deskDid}#encryption`;

      const payload = yield* Schema.decodeUnknownEffect(Defs.SigningPayload)({
        aad: {
          messageId: replyId,
          recipientDid: deskDid,
          recipientKeyId,
          senderDid: phoneDid,
        },
        body: { $bytes: "eWVz" },
        replyTo: { messageId: askId, senderDid: deskDid },
        suite: plaintextSuite,
        version: 1,
      });

      const reply = yield* seal({
        payload,
        recipientKeyId,
        signingKey: phone.signing.privateKey,
        signingKeyId: phone.signingId,
      });

      mail.set(replyId, reply);
      yield* door.reply(askId, replyId, phoneDid);
      expect(entries).toHaveLength(0);

      const reopened = connect();
      yield* reopened.reconcile();
      yield* reopened.reconcile();
      expect(entries).toHaveLength(1);
      expect(entries[0]).not.toHaveProperty("witness");
      entries.push({ messageId: inbound.id, verified: true });
      expect(
        (yield* Effect.flip(reopened.use(inbound.id, action, "pi-entry")))
          .reason
      ).toBe("message");
      entries.pop();
      expect(
        (yield* Effect.flip(
          reopened.use(inbound.id, "Refund Bob $49", "pi-entry")
        )).reason
      ).toBe("message");

      for (const id of [askId, replyId]) {
        unavailable = id;
        expect(
          (yield* Effect.flip(reopened.use(inbound.id, action, "pi-entry")))
            .reason
        ).toBe("admission");
      }

      unavailable = undefined;
      yield* Effect.acquireRelease(
        serveDoor(
          directory,
          () => {},
          (request) =>
            reopened
              .use(request.id, request.action, request.entryId, request)
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false)
              )
        ),
        (close) => Effect.sync(close)
      );

      const request = Request.cases.CountersignUse.make({
        action,
        entryId: "pi-entry",
        id: inbound.id,
        sessionId: "pi",
        sha256: hashMessage(inbound.text),
        threadId: inbound.threadId,
      });

      expect(
        (yield* callDoor(directory, {
          ...request,
          sha256: hashMessage("different"),
        }))._tag
      ).toBe("Unavailable");
      expect((yield* callDoor(directory, request))._tag).toBe(
        "CountersignAccepted"
      );
      expect((yield* callDoor(directory, request))._tag).toBe("Unavailable");
      expect(
        (yield* Effect.flip(reopened.use(inbound.id, action, "pi-entry")))
          .reason
      ).toBe("replayed");
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { arbitrary: { runs: 6 } }
);
