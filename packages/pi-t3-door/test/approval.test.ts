/* oxlint-disable typescript/promise-function-async -- Effect wraps fixture WebCrypto and worker seams. */
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { openCiphertext } from "@rat-king/envelope";
import { canonical, plaintext } from "@rat-king/envelope/canonical";
import * as Defs from "@rat-king/lexicon/defs";
import * as Admission from "@rat-king/lexicon/mailbox.getAdmission";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { Bytes } from "@rat-king/lexicon/runtime";
import * as Resolve from "@rat-king/lexicon/runtime.resolveLease";
import type { Response, Transport } from "@rat-king/lexicon/transport";
import { Clock, DateTime, Effect, FileSystem, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { encodeAdmittedEnvelope } from "../src/admission-client.ts";
import { approvalMail } from "../src/approval-mail.ts";
import { ProofSchema, approval } from "../src/approval.ts";
import { Request } from "../src/contract.ts";
import {
  approvalMillis,
  makeChallenge,
  phoneAgreementKey,
  verifyCountersign,
} from "../src/countersign.ts";
import { hashMessage } from "../src/host.ts";
import { openLedger } from "../src/ledger.ts";
import { callDoor, serveDoor } from "../src/socket.ts";
import {
  deskDid,
  party,
  phoneDid,
  replyId,
  signYes,
} from "./approval-fixture.ts";

const response = <A>(body: A) => ({ body, kind: "json" as const, status: 200 });

const encodePeer = Schema.encodeSync(Peer.Output);

const encodeSend = Schema.encodeSync(Send.Output);

const decodeSend = Schema.decodeUnknownSync(Send.Input);

const decodeReceipt = Schema.decodeUnknownSync(Defs.Receipt);

const encodeBytes = Schema.encodeSync(Bytes);

for (const privacy of ["customer-data", "no-customer-data"] as const) {
  it.effect.prop(
    `${privacy}: admitted approval survives a missing append, but cannot be substituted or reused`,
    [
      Schema.String.check(
        Schema.makeFilter((text) => !/[\uD800-\uDFFF]/u.test(text))
      ),
    ],
    ([text]) =>
      Effect.gen(function* roundTrip() {
        const desk = yield* party(deskDid);
        const phone = yield* party(phoneDid);
        const rotated = yield* party(phoneDid);
        let registered = phone.document;
        const agreementId = `${phoneDid}#encryption`;

        const replacedAgreement = {
          ...phone.document,
          verificationMethod: phone.document.verificationMethod.map((entry) =>
            entry.id === agreementId
              ? (rotated.document.verificationMethod.find(
                  (method) => method.id === agreementId
                ) ?? entry)
              : entry
          ),
        };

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
          text: `synthetic T3 turn: ${text}`,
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
        const attempts: Send.InputValue[] = [];
        const leaseId = "3aaaaaaaaaaaf";
        const generation = 7;
        let failFencedSend = privacy === "customer-data";
        let unavailable: string | undefined;
        const missing = { body: "missing", kind: "text" as const, status: 404 };

        const transport: Transport["Service"] = {
          request: (request) =>
            Effect.sync(() => {
              if (request.nsid === Peer.Method.nsid) {
                const document =
                  request.params?.did === phoneDid ? registered : desk.document;

                return response(
                  encodePeer({
                    directory: "projected",
                    document,
                  })
                );
              }

              if (request.nsid === Resolve.Method.nsid) {
                expect(request.method).toBe("GET");
                expect(request.params).toEqual({ did: deskDid });

                return response({
                  lease: {
                    did: deskDid,
                    expiresAt: DateTime.formatIso(
                      DateTime.makeUnsafe(now + 60_000)
                    ),
                    generation,
                    harness: {
                      $type: "sh.mschf.ratking.runtime.lease#pi",
                      sessionId: "synthetic",
                    },
                    leaseId,
                  },
                });
              }

              if (request.nsid === Send.Method.nsid) {
                const input = decodeSend(request.input);
                attempts.push(input);
                const { envelope } = input;

                if (
                  input.leaseId !== leaseId ||
                  input.generation !== generation
                ) {
                  return {
                    body: { error: "LeaseMismatch" },
                    kind: "json" as const,
                    status: 409,
                  };
                }

                if (failFencedSend) {
                  return {
                    body: { error: "MailboxUnavailable" },
                    kind: "json" as const,
                    status: 503,
                  };
                }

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

        const connect = (claimLedger = ledger.countersign) =>
          approval(claimLedger, "pi", approvals, {
            append: (proof) => {
              entries.push(proof);
            },
            list: () => entries,
          });

        const door = connect();
        const action = "Refund Alice $49";
        ledger.queue(inbound);
        expect(
          (yield* Effect.flip(door.start(inbound.id, action, privacy))).reason
        ).toBe("message");
        ledger.acknowledge(inbound.id, "pi-entry");

        registered = rotated.document;
        expect(
          (yield* Effect.flip(door.start(inbound.id, action, privacy))).reason
        ).toBe("authority");
        registered = phone.document;
        expect(sends).toHaveLength(0);

        expect(
          (yield* Effect.flip(door.use(inbound.id, action, "pi-entry"))).reason
        ).toBe("message");

        if (privacy === "customer-data") {
          expect(
            (yield* Effect.flip(door.start(inbound.id, action, privacy))).reason
          ).toBe("admission");
          expect(attempts).toHaveLength(2);
          const reserved = ledger.countersign.pendingBy("message", inbound.id);
          expect(reserved?.envelope).toStrictEqual(attempts[1]?.envelope);
          expect(mail.size).toBe(0);
          failFencedSend = false;
        }

        const askId = yield* door.start(inbound.id, action, privacy);
        expect(yield* door.start(inbound.id, action, privacy)).toBe(askId);
        expect(attempts).toHaveLength(privacy === "customer-data" ? 6 : 4);
        const [first] = attempts;

        for (const [index, attempt] of attempts.entries()) {
          expect(attempt).toStrictEqual(
            index % 2 === 0 ? first : { ...first, generation, leaseId }
          );
        }

        expect(sends).toStrictEqual([sends[0], sends[0]]);
        expect(
          (yield* Effect.flip(
            door.start(inbound.id, "Refund Bob $49", privacy)
          )).reason
        ).toBe("ask");

        const flipped =
          privacy === "customer-data" ? "no-customer-data" : "customer-data";

        expect(
          (yield* Effect.flip(door.start(inbound.id, action, flipped))).reason
        ).toBe("authority");
        yield* TestClock.setTime(now + approvalMillis);
        expect(
          (yield* Effect.flip(door.start(inbound.id, action, privacy))).reason
        ).toBe("ask");
        yield* TestClock.setTime(now);

        if (privacy === "customer-data") {
          registered = replacedAgreement;
          expect(
            (yield* Effect.flip(door.start(inbound.id, action, privacy))).reason
          ).toBe("authority");
          registered = phone.document;
        }

        expect(sends).toHaveLength(2);

        const pending = ledger.countersign.pendingBy("ask", askId);

        if (pending === undefined) {
          throw new Error("Missing synthetic ask");
        }

        expect(plaintext(pending.envelope)).toBe(
          privacy === "no-customer-data"
        );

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
              ledger.countersign.reserve({
                ...attempt,
                witness: pending.witness,
              })
            )).reason
          ).toBe("replayed");
        }

        const reply = yield* signYes(phone, askId);

        mail.set(replyId, reply);

        const admitted = (envelope: Defs.EncryptedEnvelopeValue) => ({
          envelopeJson: encodeAdmittedEnvelope(envelope),
          receivedAt: now + 100,
        });

        const evidence = {
          ask: admitted(pending.envelope),
          challenge: pending.challenge,
          reply: admitted(reply),
        };

        const authority = yield* approvals.authority;

        const orphan = {
          action,
          ask: evidence.ask,
          entryId: "pi-entry",
          messageId: inbound.id,
          reply: evidence.reply,
          sessionId: "pi",
          sha256: hashMessage(inbound.text),
          threadId: inbound.threadId,
          version: 1,
        };

        entries.push(orphan);
        expect(
          (yield* Effect.flip(door.use(inbound.id, action, "pi-entry"))).reason
        ).toBe("message");
        entries.pop();

        const { witness } = pending;

        if (witness === undefined) {
          const clearWitness = {
            inner: new Uint8Array(0),
            seed: new Uint8Array(32),
          };

          const unpaired = {
            ...authority,
            phonePin: { ...authority.phonePin, keyAgreement: [] },
          };

          expect(
            (yield* Effect.flip(
              verifyCountersign(
                inbound,
                { ...evidence, witness: clearWitness },
                unpaired,
                approvals.read
              )
            )).reason
          ).toBe("ask");
        } else {
          expect(
            (yield* Effect.flip(
              verifyCountersign(inbound, evidence, authority, approvals.read)
            )).reason
          ).toBe("ask");

          const outOfBand = openLedger({
            piSessionId: "pi",
            stateDir: yield* fs.makeTempDirectoryScoped({
              prefix: "approval-orphan-",
            }),
            threadId: inbound.threadId,
          });

          yield* Effect.addFinalizer(() => Effect.sync(outOfBand.close));
          outOfBand.queue(inbound);
          outOfBand.acknowledge(inbound.id, "pi-entry");
          expect(
            (yield* Effect.flip(
              outOfBand.countersign.accept(
                inbound.id,
                { ...evidence, witness },
                authority,
                approvals.read
              )
            )).reason
          ).toBe("ask");

          const differentSeed = new Uint8Array(witness.seed);
          differentSeed[0] = ((differentSeed[0] ?? 0) + 1) % 256;

          const differentCiphertext = new Uint8Array(
            pending.envelope.ciphertext
          );

          differentCiphertext[0] = ((differentCiphertext[0] ?? 0) + 1) % 256;

          for (const [component, stored] of [
            [
              "witness",
              { ...pending, witness: { ...witness, seed: differentSeed } },
            ],
            [
              "envelope",
              {
                ...pending,
                envelope: {
                  ...pending.envelope,
                  ciphertext: differentCiphertext,
                },
              },
            ],
          ] as const) {
            const competing = openLedger({
              piSessionId: "pi",
              stateDir: yield* fs.makeTempDirectoryScoped({
                prefix: "approval-competing-",
              }),
              threadId: inbound.threadId,
            });

            yield* Effect.addFinalizer(() => Effect.sync(competing.close));
            competing.queue(inbound);
            competing.acknowledge(inbound.id, "pi-entry");
            yield* competing.countersign.reserve(stored);

            const reason = yield* competing.countersign
              .accept(
                inbound.id,
                { ...evidence, witness },
                authority,
                approvals.read
              )
              .pipe(
                Effect.match({
                  onFailure: (failure) => failure.reason,
                  onSuccess: () => "accepted",
                })
              );

            expect(reason, `mismatched ${component}`).toBe("ask");
          }
        }

        expect(
          (yield* Effect.flip(door.reply(askId, replyId, deskDid))).reason
        ).toBe("sender");
        mail.set(askId, {
          ...pending.envelope,
          ciphertext: new Uint8Array([0]),
        });
        expect(
          (yield* Effect.flip(door.reply(askId, replyId, phoneDid))).reason
        ).toBe("admission");
        mail.set(askId, pending.envelope);
        yield* door.reply(askId, replyId, phoneDid);
        expect(
          (yield* Effect.flip(door.start(inbound.id, action, privacy))).reason
        ).toBe("replayed");
        expect(entries).toHaveLength(0);

        const reopened = connect();
        yield* reopened.reconcile();
        yield* reopened.reconcile();
        expect(entries).toHaveLength(1);
        expect(entries[0]).not.toHaveProperty("witness");

        const proof = yield* Schema.decodeUnknownEffect(ProofSchema)(
          entries[0]
        );

        for (const altered of [
          { ...proof, sha256: hashMessage("other") },
          { ...proof, witness: "unexpected" },
        ]) {
          entries[0] = altered;
          expect(
            (yield* Effect.flip(reopened.use(inbound.id, action, "pi-entry")))
              .reason
          ).toBe("message");
        }

        entries[0] = proof;

        for (const [entryId, binding] of [
          ["another-pi-entry", proof],
          ["pi-entry", { ...proof, sessionId: "other-session" }],
          ["pi-entry", { ...proof, threadId: "other-thread" }],
        ] as const) {
          expect(
            (yield* Effect.flip(
              reopened.use(inbound.id, action, entryId, binding)
            )).reason
          ).toBe("message");
        }

        registered = rotated.document;
        expect(
          (yield* Effect.flip(reopened.use(inbound.id, action, "pi-entry")))
            .reason
        ).toBe("authority");

        if (witness !== undefined) {
          registered = replacedAgreement;
          expect(
            (yield* Effect.flip(reopened.use(inbound.id, action, "pi-entry")))
              .reason
          ).toBe("authority");
          registered = phone.document;

          for (const corrupt of [
            { ...witness, seed: witness.seed.map((byte) => (byte + 1) % 256) },
            { ...witness, inner: new Uint8Array([0]) },
          ]) {
            const candidate = connect({
              ...ledger.countersign,
              evidenceFor: () => ({ ...evidence, witness: corrupt }),
            });

            expect(
              (yield* Effect.flip(
                candidate.use(inbound.id, action, "pi-entry")
              )).reason
            ).toBe("ask");
          }
        }

        registered = phone.document;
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
    { arbitrary: { runs: 6 }, timeout: 20_000 }
  );
}

it.effect(
  "approval mail pins agreement, peer, send receipt and admission tuple",
  () =>
    Effect.gen(function* mailBoundaries() {
      const desk = yield* party(deskDid);
      const phone = yield* party(phoneDid);
      const now = yield* Clock.currentTimeMillis;
      const timestamp = DateTime.formatIso(DateTime.makeUnsafe(now));
      let override: Response | undefined;
      const calls: string[] = [];

      const transport: Transport["Service"] = {
        request: (request) =>
          Effect.sync(() => {
            calls.push(request.nsid);

            if (
              request.nsid === Peer.Method.nsid &&
              request.params?.did === deskDid
            ) {
              return response(
                encodePeer({ directory: "projected", document: desk.document })
              );
            }

            return (
              override ??
              response(
                encodePeer({ directory: "projected", document: phone.document })
              )
            );
          }),
      };

      const mail = approvalMail(transport, {
        deskDid,
        deskName: "desk",
        phonePin: phone.document,
        signer: desk.signing.privateKey,
        signingKeyId: desk.signingId,
      });

      const authority = yield* mail.authority;
      const agreementId = `${phoneDid}#encryption`;

      const method = phone.document.verificationMethod.find(
        (entry) => entry.id === agreementId
      );

      if (method === undefined) {
        throw new Error("Missing fixture agreement method");
      }

      yield* phoneAgreementKey(authority, agreementId);

      const pinWith = (entry: typeof method) => ({
        ...phone.document,
        verificationMethod: [entry],
      });

      for (const [label, phonePin] of [
        [
          "x",
          pinWith({
            ...method,
            publicKeyJwk: {
              ...method.publicKeyJwk,
              x: `${method.publicKeyJwk.x}A`,
            },
          }),
        ],
        [
          "y",
          pinWith({
            ...method,
            publicKeyJwk: {
              ...method.publicKeyJwk,
              y: `${method.publicKeyJwk.y}A`,
            },
          }),
        ],
        ["id", { ...phone.document, id: desk.document.id }],
        [
          "length",
          { ...phone.document, keyAgreement: [agreementId, phone.signingId] },
        ],
        ["membership", { ...phone.document, keyAgreement: [phone.signingId] }],
        ["controller", pinWith({ ...method, controller: desk.document.id })],
        [
          "duplicate method",
          { ...phone.document, verificationMethod: [method, method] },
        ],
      ] as const) {
        expect(
          (yield* Effect.flip(
            phoneAgreementKey({ ...authority, phonePin }, agreementId)
          )).reason,
          label
        ).toBe("authority");
      }

      const foreignId = `${deskDid}#encryption`;

      const foreign = {
        ...phone.document,
        keyAgreement: [foreignId],
        verificationMethod: [{ ...method, id: foreignId }],
      };

      expect(
        (yield* Effect.flip(
          phoneAgreementKey(
            { ...authority, phone: foreign, phonePin: foreign },
            foreignId
          )
        )).reason
      ).toBe("authority");

      const challenge = yield* makeChallenge(
        {
          createdAt: timestamp,
          id: "fixture-msg",
          kind: "root",
          runId: "run",
          text: "synthetic",
          threadId: "thread",
        },
        "Refund Alice $49",
        now
      );

      const withoutKey = {
        ...authority,
        phone: { ...phone.document, keyAgreement: [] },
      };

      expect(
        (yield* Effect.flip(
          mail.prepare(challenge, "customer-data", withoutKey)
        )).reason
      ).toBe("ask");

      const { envelope } = yield* mail.prepare(
        challenge,
        "no-customer-data",
        withoutKey
      );

      expect(plaintext(envelope)).toBe(true);

      const projected = {
        directory: "projected",
        document: phone.document,
      } as const;

      for (const body of [
        {
          ...encodePeer(projected),
          retired: {
            by: deskDid,
            did: phoneDid,
            name: "sample",
            retiredAt: timestamp,
          },
        },
        encodePeer({ ...projected, directory: "degraded" }),
        encodePeer({ ...projected, document: desk.document }),
      ]) {
        override = response(body);
        expect((yield* Effect.flip(mail.authority)).reason).toBe("authority");
      }

      const { messageId, recipientDid, senderDid } = envelope.aad;

      const receipt = {
        message: { messageId, senderDid },
        recipientDid,
        recordedAt: timestamp,
        seq: 1,
        state: "accepted",
      };

      for (const changed of [
        { ...receipt, state: "queued" },
        { ...receipt, recipientDid: senderDid },
        {
          ...receipt,
          message: { ...receipt.message, senderDid: recipientDid },
        },
        { ...receipt, message: { ...receipt.message, messageId: replyId } },
      ]) {
        override = response(encodeSend({ receipt: decodeReceipt(changed) }));
        expect((yield* Effect.flip(mail.send(envelope))).reason).toBe(
          "admission"
        );
      }

      override = response(encodeSend({ receipt: decodeReceipt(receipt) }));
      yield* mail.send(envelope);

      for (const rejection of [
        { body: '{"error":"LeaseMismatch"}', kind: "text", status: 409 },
        {
          body: { error: "LeaseMismatch", message: 17 },
          kind: "json",
          status: 409,
        },
        { body: { error: "LeaseMismatch" }, kind: "json", status: 500 },
      ] as const) {
        override = rejection;
        calls.length = 0;
        expect((yield* Effect.flip(mail.send(envelope))).reason).toBe(
          "admission"
        );
        expect(calls).toStrictEqual([Send.Method.nsid]);
      }

      const foreignEnvelope = {
        ...envelope,
        aad: { ...envelope.aad, senderDid: recipientDid },
      };

      override = response(
        encodeSend({
          receipt: decodeReceipt({
            ...receipt,
            message: { messageId, senderDid: recipientDid },
          }),
        })
      );
      calls.length = 0;
      expect((yield* Effect.flip(mail.send(foreignEnvelope))).reason).toBe(
        "admission"
      );
      expect(calls).toStrictEqual([]);

      override = response({
        admittedAt: timestamp,
        envelopeBytes: encodeBytes(canonical(envelope)),
      });
      const ref = { messageId, recipientDid, senderDid };
      expect(yield* mail.read(ref)).toEqual({
        envelopeJson: encodeAdmittedEnvelope(envelope),
        receivedAt: now,
      });

      for (const changed of [
        { ...ref, senderDid: recipientDid },
        { ...ref, recipientDid: senderDid },
        { ...ref, messageId: replyId },
      ]) {
        expect((yield* Effect.flip(mail.read(changed))).reason).toBe(
          "admission"
        );
      }
    })
);
