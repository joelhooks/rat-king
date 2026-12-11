/* oxlint-disable typescript/promise-function-async -- Effect wraps fixture WebCrypto; fetch is in-memory. */
import { it } from "@effect/vitest";
import { plaintext } from "@rat-king/envelope/canonical";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import * as Peer from "@rat-king/lexicon/mailbox.getPeerDocument";
import * as Send from "@rat-king/lexicon/mailbox.send";
import * as Resolve from "@rat-king/lexicon/runtime.resolveLease";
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
  "phone preview sends one signed plaintext ask, repeating the POST only to supply the live sender fence",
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

      let fenceState:
        | "none"
        | "live"
        | "foreign"
        | "missing"
        | "rotated"
        | "conflict" = "none";

      const attempts: Send.InputValue[] = [];
      const resolvedFor: string[] = [];
      let peerReads = 0;
      const leaseId = "3aaaaaaaaaaaf";
      const generation = 7;

      const transport: Transport["Service"] = {
        request: (request) =>
          Effect.gen(function* respond() {
            if (request.nsid === Peer.Method.nsid) {
              peerReads += 1;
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

            if (request.nsid === Resolve.Method.nsid) {
              expect(request.method).toBe("GET");
              expect(request.params).toEqual({ did: deskDid });
              resolvedFor.push(deskDid);

              if (fenceState === "missing") {
                return {
                  body: { error: "LeaseNotFound" },
                  kind: "json",
                  status: 404,
                } as const;
              }

              return {
                body: {
                  lease: {
                    did: fenceState === "foreign" ? phoneDid : deskDid,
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
                },
                kind: "json",
                status: 200,
              } as const;
            }

            expect(request.nsid).toBe(Send.Method.nsid);
            expect(request.method).toBe("POST");

            const input = yield* Schema.decodeUnknownEffect(Send.Input)(
              request.input
            );

            attempts.push(input);

            if (fenceState === "conflict") {
              return {
                body: { error: "Conflict" },
                kind: "json",
                status: 409,
              } as const;
            }

            const activeGeneration =
              fenceState === "rotated" ? generation + 1 : generation;

            if (
              fenceState !== "none" &&
              (input.leaseId !== leaseId ||
                input.generation !== activeGeneration)
            ) {
              return {
                body: { error: "LeaseMismatch" },
                kind: "json",
                status: 409,
              } as const;
            }

            const { envelope } = input;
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

      const self = {
        ...config,
        phonePin: yield* Schema.decodeEffect(Document)(desk.document),
      };

      for (const mode of ["--dry-run", "--send"] as const) {
        expect(
          yield* Effect.flip(previewAsk(transport, self, mode))
        ).toMatchObject({
          reason:
            "The desk and paired phone must have distinct DIDs; nothing sent.",
        });
      }

      expect(peerReads).toBe(0);
      expect(attempts).toEqual([]);

      const dry = yield* previewAsk(transport, config, "--dry-run");
      expect(dry.action).toBe("TEST: tap Cancel, do not send");
      expect(dry.expiresAt).toBe(
        DateTime.formatIso(DateTime.makeUnsafe(now + approvalMillis))
      );
      expect(dry.messageId).toMatch(
        /^[234567abcdefghijklmnopqrstuvwxyz]{13}$/u
      );
      expect(attempts).toEqual([]);
      expect(resolvedFor).toEqual([]);

      const pinMismatch = {
        ...config,
        phonePin: { ...config.phonePin, authentication: [] },
      };

      yield* previewAsk(transport, pinMismatch, "--send").pipe(Effect.flip);
      const wrongSigner = { ...config, signer: phone.signing.privateKey };
      yield* previewAsk(transport, wrongSigner, "--send").pipe(Effect.flip);
      expect(attempts).toEqual([]);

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
      expect(resolvedFor).toEqual([]);
      expect(attempts).toHaveLength(2);

      for (const scenario of [
        {
          available: true,
          fence: "live",
          posts: 2,
          reachesAdmission: 1,
          resolves: 1,
        },
        {
          available: false,
          fence: "live",
          posts: 2,
          reachesAdmission: 1,
          resolves: 1,
        },
        {
          available: true,
          fence: "foreign",
          posts: 1,
          reachesAdmission: 0,
          resolves: 1,
        },
        {
          available: true,
          fence: "missing",
          posts: 1,
          reachesAdmission: 0,
          resolves: 1,
        },
        {
          available: true,
          fence: "rotated",
          posts: 2,
          reachesAdmission: 0,
          resolves: 1,
        },
        {
          available: true,
          fence: "conflict",
          posts: 1,
          reachesAdmission: 0,
          resolves: 0,
        },
      ] as const) {
        fenceState = scenario.fence;
        receiptAvailable = scenario.available;
        attempts.length = 0;
        resolvedFor.length = 0;
        posts.length = 0;

        const outcome = yield* previewAsk(transport, config, "--send").pipe(
          Effect.result
        );

        const [initial, fenced] = attempts;
        expect(attempts).toHaveLength(scenario.posts);
        expect(resolvedFor).toHaveLength(scenario.resolves);
        expect(posts).toHaveLength(scenario.reachesAdmission);
        expect(initial).not.toHaveProperty("leaseId");
        expect(initial).not.toHaveProperty("generation");

        if (scenario.posts === 2) {
          expect(fenced).toStrictEqual({ ...initial, generation, leaseId });
        }

        if (scenario.fence === "live" && scenario.available) {
          expect(outcome).toMatchObject({ success: { messageId: posts[0] } });
        } else {
          expect(outcome).toMatchObject({
            failure: {
              reason: `No accepted receipt for ${initial?.envelope.aad.messageId}. Check admission by this ID before retrying; delivery may have succeeded.`,
            },
          });
        }
      }
    })
);
