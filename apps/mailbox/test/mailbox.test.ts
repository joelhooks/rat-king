import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxHandlers } from "@rat-king/lexicon/mailbox-handlers";
import * as Ack from "@rat-king/lexicon/mailbox.ack";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import * as Renew from "@rat-king/lexicon/runtime.renewLease";
import { Arbitrary, Clock, DateTime, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  payload,
  recipientDid,
  sealed,
  senderDid,
} from "../../../packages/envelope/test/helpers.ts";
import { staticResolver } from "../src/auth.ts";
import {
  Caller,
  handlersLayer,
  LeaseAuthority,
  leaseLayer,
} from "../src/mailbox.ts";
import { MailboxStore } from "../src/store.ts";
import { documents, testStore, unleasedSender } from "./helpers.ts";

it.effect.prop(
  "SQL admission, canonical idempotency, snapshots, lease fencing and ack durability",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 }))
    ),
    Schema.Literals(["aad", "suite", "enc", "ciphertext", "version"]),
  ],
  ([elapsed, field]) =>
    Effect.gen(function* mailboxProof() {
      const sample = yield* sealed();

      const docs = yield* documents(
        sample.keys.sender.publicKey,
        sample.keys.recipient.publicKey
      );

      const storage = yield* testStore;

      const senderLayer = handlersLayer.pipe(
        Layer.provide(unleasedSender),
        Layer.provide(storage.layer),
        Layer.provide(staticResolver(docs)),
        Layer.provide(Layer.succeed(Caller, { did: senderDid }))
      );

      const recipientLayer = handlersLayer.pipe(
        Layer.provide(unleasedSender),
        Layer.provide(storage.layer),
        Layer.provide(staticResolver(docs)),
        Layer.provide(Layer.succeed(Caller, { did: recipientDid }))
      );

      const sender = yield* Effect.gen(function* senderService() {
        return yield* MailboxHandlers;
      }).pipe(Effect.provide(senderLayer));

      const recipient = yield* Effect.gen(function* recipientService() {
        return yield* MailboxHandlers;
      }).pipe(Effect.provide(recipientLayer));

      const leases = yield* Effect.gen(function* leaseService() {
        return yield* LeaseAuthority;
      }).pipe(Effect.provide(leaseLayer.pipe(Layer.provide(storage.layer))));

      yield* TestClock.setTime(1_791_676_800_000);
      const first = yield* sender.send({ envelope: sample.envelope });
      expect(first.receipt.recordedAt).toBe("2026-10-11T00:00:00.000Z");
      yield* TestClock.adjust(elapsed);
      expect(yield* sender.send({ envelope: sample.envelope })).toEqual(first);

      const afterRotation = yield* MailboxHandlers.pipe(
        Effect.provide(
          handlersLayer.pipe(
            Layer.provide(unleasedSender),
            Layer.provide(storage.layer),
            Layer.provide(staticResolver([])),
            Layer.provide(Layer.succeed(Caller, { did: senderDid }))
          )
        )
      );

      const { envelope } = sample;

      const fresh = {
        ...envelope,
        aad: {
          ...envelope.aad,
          messageId: payload("3m7x2ka4xv22b").aad.messageId,
        },
      };

      const changes = {
        aad: { ...envelope.aad, extra: elapsed },
        ciphertext: Uint8Array.of(...envelope.ciphertext, elapsed),
        enc: Uint8Array.of(...envelope.enc, elapsed),
        suite: { ...envelope.suite, aeadId: envelope.suite.aeadId + elapsed },
        version: envelope.version + elapsed,
      };

      expect(yield* afterRotation.send({ envelope })).toEqual(first);
      expect(
        yield* Effect.flip(
          afterRotation.send({
            envelope: { ...envelope, [field]: changes[field] },
          })
        )
      ).toMatchObject({ error: "Conflict", status: 409 });
      expect(
        yield* Effect.flip(afterRotation.send({ envelope: fresh }))
      ).toMatchObject({ error: "Forbidden", status: 403 });
      expect(yield* Effect.flip(recipient.send({ envelope }))).toMatchObject({
        error: "Forbidden",
        status: 403,
      });

      const params = yield* Schema.decodeUnknownEffect(List.Params)({
        limit: 1,
        recipientDid,
      });

      const read = yield* recipient.list(params);
      expect(first.receipt.seq).toBeGreaterThan(0);
      expect(read.throughSeq).toBe(first.receipt.seq);
      expect(read.events.length).toBe(1);
      expect(read.events[0]?.previousSeq).toBe(0);
      expect(
        (yield* Schema.decodeUnknownEffect(Schema.toType(Defs.MessageEvent))(
          read.events[0]
        )).receipt.recordedAt
      ).toBe(first.receipt.recordedAt);
      expect(read.cursor).toBeUndefined();

      const input = yield* Schema.decodeUnknownEffect(Acquire.Input)({
        did: recipientDid,
        expiresAt: DateTime.formatIso(
          DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 1000)
        ),
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#pi",
          sessionId: "test",
        },
      });

      const firstLease = yield* leases.acquire(input);
      const { leaseId } = firstLease;

      const ack = yield* Schema.decodeUnknownEffect(Ack.Input)({
        generation: firstLease.generation,
        leaseId,
        message: first.receipt.message,
        recipientDid,
      });

      expect((yield* recipient.ack(ack).pipe(Effect.exit))._tag).toBe(
        "Failure"
      );
      const delivered = yield* recipient.deliver(ack);

      const transitionTime = DateTime.formatIso(
        DateTime.makeUnsafe(1_791_676_800_000 + elapsed)
      );

      expect(delivered.receipt.recordedAt).toBe(transitionTime);
      const page1 = yield* recipient.list(params);
      expect(page1.throughSeq).toBe(delivered.receipt.seq);
      expect(page1.events[0]?.seq).toBe(first.receipt.seq);
      expect(page1.cursor).toBeDefined();
      yield* leases.release({
        did: input.did,
        generation: firstLease.generation,
        leaseId: firstLease.leaseId,
      });
      const rebound = yield* leases.acquire(input);
      expect(rebound.generation).toBe(2);
      expect((yield* recipient.ack(ack).pipe(Effect.exit))._tag).toBe(
        "Failure"
      );

      const valid = {
        ...ack,
        generation: rebound.generation,
        leaseId: rebound.leaseId,
      };

      yield* TestClock.adjust(elapsed);
      const acknowledged = yield* recipient.ack(valid);
      expect(acknowledged.receipt.state).toBe("acked");
      expect(acknowledged.receipt.recordedAt).toBe(
        DateTime.formatIso(DateTime.makeUnsafe(1_791_676_800_000 + elapsed * 2))
      );
      expect(yield* recipient.ack(valid)).toEqual(acknowledged);
      expect(yield* sender.send({ envelope: sample.envelope })).toEqual(first);

      const nextParams = yield* Schema.decodeUnknownEffect(List.Params)({
        cursor: page1.cursor,
        limit: 1,
        recipientDid,
      });

      const page2 = yield* recipient.list(nextParams);
      expect(page2.throughSeq).toBe(page1.throughSeq);
      expect(page2.events[0]?.previousSeq).toBe(first.receipt.seq);
      expect(page2.events[0]?.seq).toBeGreaterThan(first.receipt.seq);
      expect(page2.events[0]?.seq).toBeLessThan(delivered.receipt.seq);
      expect(
        (yield* Schema.decodeUnknownEffect(Schema.toType(Defs.ReceiptEvent))(
          page2.events[0]
        )).receipt.recordedAt
      ).toBe(transitionTime);

      const page3 = yield* recipient.list({
        ...nextParams,
        cursor: page2.cursor ?? "",
      });

      expect(page3.throughSeq).toBe(page1.throughSeq);
      expect(page3.events[0]?.previousSeq).toBe(page2.events[0]?.seq);
      expect(page3.events[0]?.seq).toBe(delivered.receipt.seq);
      expect(acknowledged.receipt.seq).toBeGreaterThan(page3.throughSeq);
      expect(page3.cursor).toBeUndefined();
      expect((yield* sender.list(params).pipe(Effect.exit))._tag).toBe(
        "Failure"
      );
      expect(
        (yield* recipient
          .list({ ...params, afterSeq: Number.MAX_SAFE_INTEGER })
          .pipe(Effect.exit))._tag
      ).toBe("Failure");
      yield* TestClock.adjust(1001);
      expect((yield* recipient.ack(valid).pipe(Effect.exit))._tag).toBe(
        "Failure"
      );
      expect(
        (yield* leases
          .renew(
            yield* Schema.decodeUnknownEffect(Renew.Input)({
              ...input,
              generation: rebound.generation,
              leaseId: rebound.leaseId,
            })
          )
          .pipe(Effect.exit))._tag
      ).toBe("Failure");

      const store = yield* MailboxStore.pipe(Effect.provide(storage.layer));
      const retiredAt = yield* Clock.currentTimeMillis;

      const watermark = yield* store.transaction((tx) => {
        tx.setRetirement({ by: recipientDid, name: "recipient", retiredAt });

        return tx.watermark();
      });

      expect(yield* afterRotation.send({ envelope })).toEqual(first);
      expect(
        yield* Effect.flip(sender.send({ envelope: fresh }))
      ).toMatchObject({
        error: "Retired",
        status: 410,
      });
      expect(yield* store.readTransaction((tx) => tx.watermark())).toBe(
        watermark
      );
    }).pipe(Effect.scoped)
);
