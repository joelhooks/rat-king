import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { plaintextSuite, seal } from "@rat-king/envelope";
import * as Defs from "@rat-king/lexicon/defs";
import * as List from "@rat-king/lexicon/mailbox.list";
import { signingKey } from "@rat-king/lexicon/pass-webcrypto";
import { encodeDidKey, signPass } from "@rat-king/lexicon/passes";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import { PublicKey } from "@rat-king/lexicon/trust";
import {
  importSigning,
  MailboxClientError,
  ownIdentity,
  prepare,
} from "@rat-king/mailbox-client";
import { setUnopenedAside } from "@rat-king/ratking-client/unopened";
import {
  Clock,
  DateTime,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  document,
  identity,
} from "../../../packages/mailbox-client/test/identity.ts";
import { listPage } from "../../mailbox/src/inbox-page.ts";
import { LeaseAuthority, leaseLayer } from "../../mailbox/src/lease.ts";
import { deliverMessage } from "../../mailbox/src/mailbox.ts";
import { MailboxStore } from "../../mailbox/src/store.ts";
import { listWaiting } from "../../mailbox/src/waiting.ts";
import { testStoreFor } from "../../mailbox/test/helpers.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

it.effect.prop(
  "a worker letter survives an unavailable desk lookup and reopens by ID, on restart and when the reader reads it back later, after its ten-minute pass expires",
  [
    Schema.Struct({
      body: Schema.String,
      now: Schema.Int.check(
        Schema.isBetween({ maximum: 2_000_000_000, minimum: 1_700_000_000 })
      ),
      run: Defs.PassRun,
    }),
  ],
  ([sample]) =>
    Effect.gen(function* restart() {
      const desk = yield* identity("did:web:desk.example.invalid");
      const worker = yield* identity("did:web:unused.example.invalid");
      const recipient = yield* identity("did:web:recipient.example.invalid");

      const publicKey = yield* Schema.decodeUnknownEffect(PublicKey)(
        worker.signing
      );

      const workerDid = yield* encodeDidKey(publicKey);
      const workerKey = yield* importSigning(worker);

      const deskSigner = signingKey(
        yield* Schema.decodeUnknownEffect(PublicKey)(desk.signing),
        yield* importSigning(desk)
      );

      const recipientDocument = yield* document(recipient);

      const own = yield* ownIdentity(recipient);
      const deskDocument = yield* document(desk);

      const makeReader = (known: boolean) =>
        prepare({
          endpoint: "https://mailbox.example.invalid",
          own,
          peers: known
            ? [deskDocument, recipientDocument]
            : [recipientDocument],
          serviceDid: "did:web:service.example.invalid",
        });

      const payload = yield* Schema.decodeUnknownEffect(
        Schema.toType(Defs.SigningPayload)
      )({
        aad: {
          messageId: "3mxcx45mn7sea",
          recipientDid: recipient.did,
          recipientKeyId: `${recipient.did}#encryption`,
          senderDid: workerDid,
        },
        body: new TextEncoder().encode(
          JSON.stringify({
            body: sample.body,
            from: "alpha/desk",
            kind: "message",
            to: "alpha/recipient",
          })
        ),
        suite: plaintextSuite,
        version: 1,
      });

      const envelope = yield* seal({
        payload,
        recipientKey: workerKey,
        recipientKeyId: `${recipient.did}#encryption`,
        signingKey: workerKey,
        signingKeyId: `${workerDid}#${workerDid.slice("did:key:".length)}`,
      });

      const record = {
        $type: "sh.ratking.pass",
        desk: "alpha/desk",
        deskDid: desk.did,
        exp: sample.now + 600,
        iat: sample.now,
        nonce: "invented-nonce",
        run: sample.run,
        scope: ["rk.send.plain"],
        v: 1,
        worker: workerDid,
      };

      const pass = yield* signPass(deskSigner, record);

      const via = yield* Schema.decodeUnknownEffect(Defs.Via)({
        desk: record.desk,
        deskDid: desk.did,
        pass,
        run: sample.run,
        worker: workerDid,
      });

      const sent = sample.now * 1000;

      const admission = yield* Schema.decodeUnknownEffect(Defs.Receipt)({
        message: { messageId: payload.aad.messageId, senderDid: workerDid },
        recipientDid: recipient.did,
        recordedAt: iso(sent),
        seq: sent,
        state: "accepted",
        via,
      });

      const event = {
        $type: "sh.mschf.ratking.defs#messageEvent" as const,
        envelope,
        previousSeq: 0,
        receipt: admission,
        seq: sent,
      };

      const storage = yield* testStoreFor(recipient.did);
      const store = yield* MailboxStore.pipe(Effect.provide(storage.layer));

      const leases = yield* LeaseAuthority.pipe(
        Effect.provide(leaseLayer.pipe(Layer.provide(storage.layer)))
      );

      yield* store.transaction((tx) => {
        tx.append(event);
        tx.put({
          admission,
          canonicalBytes: "fixture",
          current: admission,
          envelope,
        });
      });

      const first = yield* makeReader(false);

      const failure = yield* Effect.flip(
        first.mailbox.open(envelope, admission)
      );

      expect(failure.error).toBe("UnknownSigningKey");

      const fs = yield* FileSystem.FileSystem;

      const aside = setUnopenedAside({
        dir: yield* fs.makeTempDirectoryScoped(),
        name: "recipient",
        recovery: {
          open: first.mailbox.open,
          refresh: (did) => {
            expect(did).toBe(desk.did);

            return Effect.fail(
              new MailboxClientError({
                reason: "Directory unavailable",
                status: 503,
              })
            );
          },
        },
        rejects: () => false,
      });

      yield* TestClock.setTime(sent + 331_000);

      const retry = yield* aside(
        event,
        failure,
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            store.transaction((tx) => {
              deliverMessage(tx, workerDid, payload.aad.messageId, now);
            })
          ),
          Effect.orDie
        )
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust("340 seconds");
      yield* Fiber.join(retry);

      const delivered = yield* store.readTransaction(
        (tx) => tx.get(workerDid, payload.aad.messageId)?.current
      );

      expect(delivered?.state).toBe("delivered");
      expect(Date.parse(delivered?.recordedAt ?? "")).toBeGreaterThan(
        sent + 600_000
      );

      const grant = yield* Schema.decodeUnknownEffect(Acquire.Input)({
        did: recipient.did,
        expiresAt: iso(sent + 720_000),
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#pi",
          sessionId: "restart",
        },
      });

      yield* leases.acquire(grant);

      const query = { recipientDid: admission.recipientDid };

      const latest = yield* listPage(
        { ...query, afterSeq: delivered?.seq ?? 0 },
        recipient.did
      ).pipe(Effect.provide(storage.layer));

      const readReplay = Effect.fn("Test.readReplay")(function* readReplay(
        events: List.OutputValue["events"]
      ) {
        const wire = yield* Schema.encodeEffect(List.Output)({
          events,
          throughSeq: latest.latestSeq,
        });

        const reader = yield* makeReader(true).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(request, Response.json(wire))
              )
            )
          )
        );

        const polled = yield* reader.mailbox.poll(delivered?.seq ?? 0);

        const replay = yield* Schema.decodeUnknownEffect(
          Schema.toType(Defs.MessageEvent)
        )(polled.events[0]);

        const page = yield* reader.mailbox.list({
          afterSeq: (delivered?.seq ?? 1) - 1,
          limit: 1,
        });

        const listed = yield* Schema.decodeUnknownEffect(
          Schema.toType(Defs.MessageEvent)
        )(page.events[0]);

        return { listed, reader, replay };
      });

      const { listed, reader, replay } = yield* readReplay(latest.events);

      const byId = yield* listPage(
        { ...query, id: admission.message.messageId },
        recipient.did
      ).pipe(Effect.provide(storage.layer));

      const waiting = yield* listWaiting(
        { recipientDid: query.recipientDid },
        recipient.did
      ).pipe(Effect.provide(storage.layer));

      const rows = [
        listed,
        replay,
        ...(byId.messages ?? []),
        ...waiting.messages,
      ];

      expect(rows).toHaveLength(4);
      expect(latest.events[0]).toMatchObject({
        admittedAt: admission.recordedAt,
        receipt: delivered,
      });

      const original = yield* Schema.decodeUnknownEffect(
        Schema.toType(Defs.MessageEvent)
      )(latest.events[0]);

      const legacy = {
        $type: "sh.mschf.ratking.defs#messageEvent" as const,
        envelope: original.envelope,
        receipt: original.receipt,
        seq: original.seq,
      };

      const expiredAtAdmission = yield* Schema.decodeUnknownEffect(
        Schema.toType(Defs.MessageEvent)
      )({
        ...legacy,
        admittedAt: iso(sent + 661_000),
      });

      for (const old of [
        legacy,
        { ...expiredAtAdmission, $type: legacy.$type },
      ]) {
        const stale = yield* readReplay([old]);

        expect(
          yield* Effect.isFailure(
            stale.reader.mailbox.open(
              stale.replay.envelope,
              stale.replay.receipt
            )
          )
        ).toBe(true);
      }

      for (const row of rows) {
        expect(row.receipt.state).toBe("delivered");
        expect(
          (yield* reader.mailbox.open(row.envelope, row.receipt)).tid
        ).toBe(payload.aad.messageId);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))
    ),
  { arbitrary: { runs: 5 } }
);
