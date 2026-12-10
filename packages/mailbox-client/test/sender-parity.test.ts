/* oxlint-disable typescript/promise-function-async -- Lazy WebCrypto test adapters. */
import { it } from "@effect/vitest";
import { open } from "@rat-king/envelope";
import { plaintextBody } from "@rat-king/envelope/signed";
import type * as Defs from "@rat-king/lexicon/defs";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { Arbitrary, Effect, Layer, Predicate, Result, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { importAgreement } from "../src/identity.ts";
import { ownIdentity, prepare } from "../src/prepare.ts";
import { prepareSender } from "../src/sender.ts";
import { document, identity } from "./identity.ts";

const StatusChoice = Schema.Literals([200, 409, 503]);

const LeaseChoice = Schema.Literals(["active", "absent", "unavailable"]);

const RefreshChoice = Schema.Literals(["live", "retired", "conflict"]);

it.effect.prop(
  "prepareSender matches prepare on seal, sealPayload, send, sendSealed, and CC outcomes",
  [
    Arbitrary.schema(Schema.Boolean),
    Arbitrary.schema(StatusChoice),
    Arbitrary.schema(StatusChoice),
  ],
  ([encrypt, primaryStatus, ccStatus]) =>
    Effect.gen(function* verifySendParity() {
      const sender = yield* identity("did:web:sender.invalid");

      const recipient = yield* identity("did:web:recipient.invalid");

      const watcher = yield* identity("did:web:watcher.invalid");

      const docs = yield* Effect.forEach(
        [sender, recipient, watcher],
        document
      );

      const signingDoc = docs
        .find((value) => value.id === sender.did)
        ?.verificationMethod.find(
          (value) => value.id === `${sender.did}#atproto`
        );

      if (signingDoc === undefined) {
        throw new Error("Missing sender signing verification method");
      }

      const signingPublic = yield* Effect.tryPromise(() =>
        crypto.subtle.importKey(
          "jwk",
          signingDoc.publicKeyJwk,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["verify"]
        )
      ).pipe(Effect.orDie);

      const recipientAgreement = yield* importAgreement(recipient);

      const makeHttp = () => {
        const sent: Defs.EncryptedEnvelopeValue[] = [];

        const client = HttpClient.make((request) =>
          Effect.gen(function* respond() {
            if (!Predicate.isTagged(request.body, "Uint8Array")) {
              throw new Error("Expected JSON body");
            }

            const text = new TextDecoder().decode(request.body.body);

            const input = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(Send.Input)
            )(text).pipe(Effect.orDie);

            sent.push(input.envelope);

            const isCc = input.envelope.aad.recipientDid === watcher.did;

            const status = isCc ? ccStatus : primaryStatus;

            const receipt = {
              message: {
                messageId: input.envelope.aad.messageId,
                senderDid: sender.did,
              },
              recipientDid: input.envelope.aad.recipientDid,
              seq: sent.length,
              state: "accepted",
            };

            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                status === 200
                  ? { receipt }
                  : { error: status === 409 ? "Conflict" : "Unavailable" },
                { status }
              )
            );
          })
        );

        return { client, sent };
      };

      const own = yield* ownIdentity(sender);

      const options = {
        endpoint: "https://mailbox.invalid",
        names: {
          from: "sender",
          peers: { [recipient.did]: "recipient" },
        },
        own,
        peers: docs,
        serviceDid: "did:web:service.invalid",
      };

      const fullHttp = makeHttp();

      const senderHttp = makeHttp();

      const full = yield* prepare(options).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, fullHttp.client))
      );

      const slim = yield* prepareSender(options).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, senderHttp.client))
      );

      const body = "parity payload body";

      const fullEnv = yield* full.seal(recipient.did, body, { encrypt });

      const slimEnv = yield* slim.seal(recipient.did, body, { encrypt });

      expect(slimEnv.aad.senderDid).toBe(fullEnv.aad.senderDid);

      expect(slimEnv.aad.recipientDid).toBe(fullEnv.aad.recipientDid);

      expect(slimEnv.aad.recipientKeyId).toBe(fullEnv.aad.recipientKeyId);

      const openText = (envelope: Defs.EncryptedEnvelopeValue) =>
        encrypt
          ? open({
              envelope,
              recipientDid: recipient.did,
              recipientKey: recipientAgreement,
              recipientKeyId: `${recipient.did}#encryption`,
              resolveSigningKey: () => Effect.succeed(signingPublic),
            }).pipe(
              Effect.map((opened) => new TextDecoder().decode(opened.body))
            )
          : plaintextBody(envelope);

      expect(yield* openText(slimEnv)).toBe(yield* openText(fullEnv));

      const fullPayload = yield* full.sealPayload(recipient.did, body, {
        encrypt,
        summary: "sum",
      });

      const slimPayload = yield* slim.sealPayload(recipient.did, body, {
        encrypt,
        summary: "sum",
      });

      const fullDecoded = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
      )(yield* openText(fullPayload.envelope));

      const slimDecoded = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
      )(yield* openText(slimPayload.envelope));

      expect({ ...slimDecoded, thread: "norm" }).toEqual({
        ...fullDecoded,
        thread: "norm",
      });

      const fullSend = yield* full.send(fullEnv, { cc: watcher.did });

      const slimSend = yield* slim.send(slimEnv, { cc: watcher.did });

      expect(slimSend._tag).toBe(fullSend._tag);

      expect(slimSend.cc?._tag).toBe(fullSend.cc?._tag);

      expect(senderHttp.sent.length).toBe(fullHttp.sent.length);

      const fullSealed = yield* full.sendSealed(fullPayload.envelope);

      const slimSealed = yield* slim.sendSealed(slimPayload.envelope);

      expect(slimSealed._tag).toBe(fullSealed._tag);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "prepareSender matches prepare on refresh, presence, and resolveLease",
  [
    Arbitrary.schema(RefreshChoice),
    Arbitrary.schema(Schema.Literals(["read", "send"])),
    Arbitrary.schema(LeaseChoice),
  ],
  ([refreshMode, purpose, leaseMode]) =>
    Effect.gen(function* verifyControlParity() {
      const sender = yield* identity("did:web:sender.invalid");

      const peer = yield* identity("did:web:peer.invalid");

      const replacement = yield* identity(peer.did);

      const senderDoc = yield* document(sender);

      const peerDoc = yield* document(peer);

      const replacementDoc = yield* document(replacement);

      const leaseBody = {
        lease: {
          did: peer.did,
          expiresAt: "2099-01-01T00:00:00.000Z",
          generation: 2,
          harness: {
            host: "test-host",
            kind: "pi",
            session: "test-session",
          },
          leaseId: "3mxcx45mn7sex",
          renders: ["sh.mschf.ratking.relay#outbound"],
        },
      };

      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const url = new URL(request.url);

          if (url.pathname.endsWith(".getPeerDocument")) {
            const payload =
              refreshMode === "retired"
                ? {
                    document: peerDoc,
                    retired: {
                      by: sender.did,
                      did: peer.did,
                      name: "peer",
                      retiredAt: "2026-01-01T00:00:00.000Z",
                      successor: "peer-next",
                    },
                  }
                : {
                    document:
                      refreshMode === "conflict" ? replacementDoc : peerDoc,
                  };

            return HttpClientResponse.fromWeb(request, Response.json(payload));
          }

          if (url.pathname.endsWith(".resolveLease")) {
            if (leaseMode === "active") {
              return HttpClientResponse.fromWeb(
                request,
                Response.json(leaseBody)
              );
            }

            const status = leaseMode === "absent" ? 404 : 503;

            const error = leaseMode === "absent" ? "LeaseNotFound" : "Down";

            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error }, { status })
            );
          }

          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "NotFound" }, { status: 404 })
          );
        })
      );

      const own = yield* ownIdentity(sender);

      const peers =
        refreshMode === "conflict" ? [senderDoc, peerDoc] : [senderDoc];

      const options = {
        endpoint: "https://mailbox.invalid",
        own,
        peers,
        serviceDid: "did:web:service.invalid",
      };

      const full = yield* prepare(options).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, http))
      );

      const slim = yield* prepareSender(options).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, http))
      );

      const fullRefresh = yield* full
        .refresh(peer.did, purpose)
        .pipe(Effect.result);

      const slimRefresh = yield* slim
        .refresh(peer.did, purpose)
        .pipe(Effect.result);

      expect(Result.isSuccess(slimRefresh)).toBe(Result.isSuccess(fullRefresh));

      if (Result.isSuccess(fullRefresh) && Result.isSuccess(slimRefresh)) {
        expect(slimRefresh.success).toEqual(fullRefresh.success);
      }

      if (Result.isFailure(fullRefresh) && Result.isFailure(slimRefresh)) {
        expect(slimRefresh.failure.error).toBe(fullRefresh.failure.error);

        expect(slimRefresh.failure.status).toBe(fullRefresh.failure.status);
      }

      const fullPresence = yield* full.presence(peer.did).pipe(Effect.result);

      const slimPresence = yield* slim.presence(peer.did).pipe(Effect.result);

      expect(slimPresence).toEqual(fullPresence);

      const fullLease = yield* full.resolveLease(peer.did).pipe(Effect.result);

      const slimLease = yield* slim.resolveLease(peer.did).pipe(Effect.result);

      expect(Result.isSuccess(slimLease)).toBe(Result.isSuccess(fullLease));

      if (Result.isSuccess(fullLease) && Result.isSuccess(slimLease)) {
        expect(slimLease.success).toEqual(fullLease.success);
      }

      if (Result.isFailure(fullLease) && Result.isFailure(slimLease)) {
        expect(slimLease.failure.error).toBe(fullLease.failure.error);

        expect(slimLease.failure.status).toBe(fullLease.failure.status);
      }
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 12 } }
);
