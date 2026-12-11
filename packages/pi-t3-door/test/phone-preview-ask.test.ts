/* oxlint-disable typescript/promise-function-async -- Effect wraps fixture WebCrypto; fetch is in-memory. */
import { it } from "@effect/vitest";
import { plaintext } from "@rat-king/envelope/canonical";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { Transport } from "@rat-king/lexicon/transport";
import { Claims, Document, unbase64url } from "@rat-king/mailbox-client/auth";
import { Identity } from "@rat-king/mailbox-client/identity";
import { Clock, DateTime, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect } from "vitest";

import {
  previewAsk,
  previewTransportLayer,
} from "../scripts/phone-preview-ask.ts";
import { approvalMillis } from "../src/countersign.ts";
import { deskDid, party, phoneDid } from "./approval-fixture.ts";

it.effect(
  "phone preview's HTTP transport signs peer reads for the mailbox audience",
  () =>
    Effect.gen(function* mailboxAuth() {
      const desk = yield* party(deskDid);

      const identity = yield* Schema.decodeUnknownEffect(Identity)({
        agreement: yield* cryptoOperation(() =>
          crypto.subtle.exportKey("jwk", desk.agreement.privateKey)
        ),
        did: deskDid,
        signing: yield* cryptoOperation(() =>
          crypto.subtle.exportKey("jwk", desk.signing.privateKey)
        ),
      });

      const authorization: (string | null)[] = [];

      const fetch: typeof globalThis.fetch = (_input, init) => {
        authorization.push(new Headers(init?.headers).get("authorization"));

        return Promise.resolve(Response.json({}));
      };

      const serviceDid = "did:web:mail.example.invalid";
      const audience = "did:web:mail.example.invalid#mailbox";

      for (const configuredDid of [serviceDid, audience]) {
        yield* Transport.use((transport) =>
          transport.request({
            input: undefined,
            method: "GET",
            nsid: Peer.Method.nsid,
            params: { did: phoneDid },
          })
        ).pipe(
          Effect.provide(
            previewTransportLayer(
              "https://mail.example.invalid",
              configuredDid,
              identity
            ).pipe(Layer.provide(FetchHttpClient.layer))
          ),
          Effect.provideService(FetchHttpClient.Fetch, fetch)
        );
      }

      expect(authorization).toHaveLength(2);

      for (const header of authorization) {
        const payload = header?.split(".")[1] ?? "";

        const claims = yield* Schema.decodeEffect(
          Schema.fromJsonString(Claims)
        )(new TextDecoder().decode(unbase64url(payload)));

        expect(claims.aud).toBe(audience);
      }
    })
);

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
