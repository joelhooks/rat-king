import { it } from "@effect/vitest";
import { plaintext } from "@rat-king/envelope/canonical";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import * as Send from "@rat-king/lexicon/mailbox.send";
import type { Transport } from "@rat-king/lexicon/transport";
import { Document } from "@rat-king/mailbox-client/auth";
import { Clock, DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";

import { previewAsk } from "../scripts/phone-preview-ask.ts";
import { approvalMillis } from "../src/countersign.ts";
import { deskDid, party, phoneDid } from "./approval-fixture.ts";

it.effect(
  "phone preview validates without a POST, sends one signed plaintext ask, and never retries an ambiguous receipt",
  () =>
    Effect.gen(function* phonePreview() {
      const desk = yield* party(deskDid);
      const phone = yield* party(phoneDid);

      const config = {
        deskDid,
        deskName: "sample/desk",
        phonePin: yield* Schema.decodeEffect(Document)(phone.document),
        signer: desk.signing.privateKey,
        signingKeyId: desk.signingId,
      };

      const posts: string[] = [];
      const now = yield* Clock.currentTimeMillis;
      const recordedAt = DateTime.formatIso(DateTime.makeUnsafe(now));
      let receiptAvailable = true;

      const transport: Transport["Service"] = {
        request: (request) =>
          Effect.gen(function* respond() {
            if (request.nsid === Peer.Method.nsid) {
              expect(request.method).toBe("GET");
              const peer = request.params?.did === deskDid ? desk : phone;

              return {
                body: yield* Schema.encodeEffect(Peer.Output)({
                  document: peer.document,
                }),
                kind: "json",
                status: 200,
              } as const;
            }

            expect(request.nsid).toBe(Send.Method.nsid);
            expect(request.method).toBe("POST");

            const { envelope } = yield* Schema.decodeUnknownEffect(Send.Input)(
              request.input
            );

            const { messageId, recipientDid, senderDid } = envelope.aad;
            posts.push(messageId);
            expect(plaintext(envelope)).toBe(true);
            expect(recipientDid).toBe(phoneDid);
            expect(senderDid).toBe(deskDid);

            if (!receiptAvailable) {
              return {
                body: "unavailable",
                kind: "text",
                status: 503,
              } as const;
            }

            return {
              body: {
                receipt: {
                  message: { messageId, senderDid },
                  recipientDid,
                  recordedAt,
                  seq: 1,
                  state: "accepted",
                },
              },
              kind: "json",
              status: 200,
            } as const;
          }).pipe(Effect.orDie),
      };

      const dry = yield* previewAsk(transport, config, "--dry-run");
      expect(dry.action).toBe("TEST: tap Cancel, do not send");
      expect(dry.expiresAt).toBe(
        DateTime.formatIso(DateTime.makeUnsafe(now + approvalMillis))
      );
      expect(dry.messageId).toMatch(
        /^[234567abcdefghijklmnopqrstuvwxyz]{13}$/u
      );
      expect(posts).toEqual([]);

      const pinMismatch = {
        ...config,
        phonePin: { ...config.phonePin, authentication: [] },
      };

      yield* previewAsk(transport, pinMismatch, "--send").pipe(Effect.flip);
      const wrongSigner = { ...config, signer: phone.signing.privateKey };
      yield* previewAsk(transport, wrongSigner, "--send").pipe(Effect.flip);
      expect(posts).toEqual([]);

      const sent = yield* previewAsk(transport, config, "--send");
      expect(posts).toEqual([sent.messageId]);
      expect({ ...sent, messageId: dry.messageId }).toEqual(dry);

      receiptAvailable = false;

      const uncertain = yield* previewAsk(transport, config, "--send").pipe(
        Effect.flip
      );

      expect(posts).toHaveLength(2);
      expect(uncertain).toMatchObject({
        reason: `No accepted receipt for ${posts[1]}. Check admission by this ID before retrying; delivery may have succeeded.`,
      });
    })
);
