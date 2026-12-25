import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { layer, RatKingMailbox } from "@rat-king/mailbox-client";
import { Directory } from "@rat-king/ratking-client/directory";
import { PayloadJson } from "@rat-king/ratking-client/payload";
import { RatKing } from "@rat-king/ratking-client/ratking";
import {
  DateTime,
  Effect,
  FileSystem,
  Option,
  Predicate,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { document, identity } from "../../mailbox-client/test/identity.ts";
import { runAction } from "../src/tool.ts";
import { missingPeerResponse } from "./fake-mailbox.ts";
import { harness } from "./harness.ts";

it.live.prop(
  "cc seals identical signed payloads rooted at the first id, resolving every recipient and refusing any self target before admission",
  [
    Schema.Boolean,
    Schema.String.check(Schema.isPattern(/\S/u)),
    Schema.Boolean,
  ],
  ([encrypt, body, quiet]) =>
    Effect.gen(function* ccProof() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const envelopes: Defs.EncryptedEnvelopeValue[] = [];
      let rejectCopy = false;

      const http = HttpClient.make((request) =>
        Effect.gen(function* fakeMailbox() {
          const missing = missingPeerResponse(
            request,
            "did:web:missing.agents.example.invalid"
          );

          if (missing !== undefined) {
            return HttpClientResponse.fromWeb(request, missing);
          }

          if (
            !request.url.endsWith("sh.mschf.ratking.mailbox.send") ||
            !Predicate.isTagged(request.body, "Uint8Array")
          ) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: "MailboxUnavailable" }, { status: 503 })
            );
          }

          const input = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Struct({ envelope: Defs.EncryptedEnvelope })
            )
          )(new TextDecoder().decode(request.body.body)).pipe(Effect.orDie);

          envelopes.push(input.envelope);

          if (rejectCopy && input.envelope.aad.recipientDid.includes("bob")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: "Conflict" }, { status: 409 })
            );
          }

          const behind = input.envelope.aad.recipientDid.includes("bob")
            ? {
                lastAckAt: DateTime.formatIso(
                  DateTime.subtract(yield* DateTime.now, { minutes: 545 })
                ),
                quietWaiting: 76,
              }
            : null;

          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              ...behind,
              receipt: {
                message: {
                  messageId: input.envelope.aad.messageId,
                  senderDid: input.envelope.aad.senderDid,
                },
                recipientDid: input.envelope.aad.recipientDid,
                seq: envelopes.length,
                state: "accepted",
              },
            })
          );
        })
      );

      const peers = [
        yield* identity("did:web:alice.agents.example.invalid"),
        yield* identity("did:web:bob.agents.example.invalid"),
      ];

      yield* Effect.gen(function* proof() {
        const directory = yield* Directory;
        const ratking = yield* RatKing;

        for (const peer of peers) {
          yield* directory.record(
            peer.did.includes("alice") ? "alice" : "bob",
            yield* document(peer)
          );
        }

        yield* ratking.run(
          {
            alive: () => false,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            reads: false,
            session: "cc-test",
          },
          () => Effect.void
        );

        for (const refusal of [
          ratking
            .send("missing", body, { kind: "ask", quiet: true })
            .pipe(Effect.asVoid),
          ratking
            .ask("missing", body, undefined, { quiet: true })
            .pipe(Effect.asVoid),
        ]) {
          const error = yield* refusal.pipe(Effect.flip);
          expect(error._tag).toBe("QuietAsk");
          expect(envelopes).toHaveLength(0);
        }

        for (const target of ["alice", "tester"]) {
          const self = yield* ratking
            .send(target, body, { cc: ["bob", "tester"], encrypt })
            .pipe(Effect.flip);

          expect(self.code).toBe("Self");
          expect(envelopes).toHaveLength(0);
        }

        const tool = yield* runAction("ratking", 600, {
          action: "send",
          cc: ["missing", "bob", "alice", "bob"],
          encrypt,
          message: body,
          quiet,
          to: "alice",
        });

        expect(tool.isError).toBe(false);
        expect(tool.text).toContain("CC skipped: missing");
        expect(tool.text).toContain(
          quiet ? "alice: quiet copy, no wake" : "alice: woken (to)"
        );
        expect(tool.text.split("\n")).toContain(
          "bob: quiet copy, no wake (cc: shows next turn or at its digest). This name last read mail 9 h ago; 76 quiet messages have arrived since. If it must act today, wake it: send with to: and without quiet."
        );
        expect(tool.text.match(/last read mail/gu)).toHaveLength(1);
        const [firstEnvelope] = envelopes;

        if (firstEnvelope === undefined) {
          throw new Error("Missing envelope");
        }

        const delivered = { id: firstEnvelope.aad.messageId };

        expect(envelopes).toHaveLength(2);
        expect(
          new Set(envelopes.map((envelope) => envelope.aad.messageId)).size
        ).toBe(2);
        const texts: string[] = [];

        for (const envelope of envelopes) {
          const peer = peers.find(
            (candidate) => candidate.did === envelope.aad.recipientDid
          );

          if (peer === undefined) {
            throw new Error("Unknown recipient");
          }

          const opened = yield* RatKingMailbox.use((mailbox) =>
            mailbox.open(envelope)
          ).pipe(
            Effect.provide(
              layer({
                documents: yield* Schema.decodeUnknownEffect(
                  Schema.Array(Schema.toType(Defs.DidDocument))
                )(yield* directory.documents),
                endpoint: "https://mailbox.example.invalid",
                identity: peer,
                serviceDid: "did:web:mailbox.example.invalid",
              })
            )
          );

          expect(opened.encrypted).toBe(encrypt);
          texts.push(opened.body);
          const payload = yield* Schema.decodeEffect(PayloadJson)(opened.body);
          expect(payload.quiet).toBe(quiet ? true : undefined);
          expect(payload).toMatchObject({
            body,
            cc: ["bob"],
            from: "tester",
            thread: delivered.id,
            to: "alice",
          });
        }

        expect(new Set(texts).size).toBe(1);
        rejectCopy = true;

        const partial = yield* ratking
          .send("alice", body, { cc: ["bob"], encrypt })
          .pipe(Effect.flip);

        expect(partial.code).toBe("Partial");
        expect(partial.reason).toContain("Accepted by alice");
        expect(envelopes).toHaveLength(4);

        const original = "3m7x2ka4xv22a";
        const [peer] = peers;

        if (peer === undefined) {
          throw new Error("Missing reply recipient");
        }

        const direct = yield* ratking.send("alice", body, {
          encrypt,
          replyTo: { messageId: original, senderDid: peer.did },
          thread: original,
        });

        const envelope = envelopes.find(
          (entry) => entry.aad.messageId === direct.id
        );

        if (envelope === undefined) {
          throw new Error("Missing reply envelope");
        }

        const opened = yield* RatKingMailbox.use((mailbox) =>
          mailbox.open(envelope)
        ).pipe(
          Effect.provide(
            layer({
              documents: yield* Schema.decodeUnknownEffect(
                Schema.Array(Schema.toType(Defs.DidDocument))
              )(yield* directory.documents),
              endpoint: "https://mailbox.example.invalid",
              identity: peer,
              serviceDid: "did:web:mailbox.example.invalid",
            })
          )
        );

        expect(opened.replyTo).toEqual({
          messageId: original,
          senderDid: peer.did,
        });
        expect(
          (yield* Schema.decodeEffect(PayloadJson)(opened.body)).thread
        ).toBe(original);
      }).pipe(Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 30_000 }
);
