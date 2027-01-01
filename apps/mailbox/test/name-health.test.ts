import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxHandlers } from "@rat-king/lexicon/mailbox-handlers";
import * as Health from "@rat-king/lexicon/mailbox.nameHealth";
import * as Acquire from "@rat-king/lexicon/runtime.acquireLease";
import { Transport } from "@rat-king/lexicon/transport";
import { readMailboxHealth } from "@rat-king/mailbox-client/health";
import { Clock, DateTime, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  sealed,
  recipientDid,
  senderDid,
} from "../../../packages/envelope/test/helpers.ts";
import { wakeIntent } from "../../../packages/mailbox-client/src/payload.ts";
import { staticResolver } from "../src/auth.ts";
import {
  Caller,
  handlersLayer,
  LeaseAuthority,
  leaseLayer,
} from "../src/mailbox.ts";
import { nameHealth } from "../src/name-health.ts";
import { documents, testStore, unleasedSender } from "./helpers.ts";

const Inputs = Schema.Struct({
  declared: Schema.Boolean,
  kind: Schema.Literals(["message", "data"]),
  primary: Schema.Boolean,
  quiet: Schema.Boolean,
});

const transport = (body: typeof Health.Output.Encoded) =>
  Transport.of({
    request: () => Effect.succeed({ body, kind: "json", status: 200 }),
  });

const operator = "did:web:operator.example.invalid";

for (const state of [
  "accepted",
  "queued",
  "delivered",
  "acked",
  "expired",
  "failed",
]) {
  it.effect.prop(
    `${state} mail contributes to health only while unacknowledged, without a reader`,
    [Inputs],
    ([input]) =>
      Effect.gen(function* proof() {
        const sample = yield* sealed();
        const storage = yield* testStore;
        const intent = wakeIntent(input.kind, input.primary, input.quiet);

        const receipt = yield* Schema.decodeUnknownEffect(Defs.Receipt)({
          message: {
            messageId: sample.envelope.aad.messageId,
            senderDid,
          },
          recipientDid,
          recordedAt: "2026-10-11T00:00:00.000Z",
          seq: 1,
          state,
        });

        if (input.declared) {
          Object.assign(receipt, intent);
        }

        const envelope = yield* Schema.encodeEffect(Defs.EncryptedEnvelope)(
          sample.envelope
        );

        storage.sql.exec(
          "INSERT INTO messages (sender,tid,value) VALUES (?,?,?)",
          senderDid,
          receipt.message.messageId,
          JSON.stringify({
            admission: { ...receipt, state: "accepted" },
            current: receipt,
            envelope,
          })
        );

        const params = yield* Schema.decodeUnknownEffect(Health.Params)({
          name: "recipient",
          recipientDid,
        });

        const health = yield* nameHealth(storage.sql, params, operator, [
          operator,
        ]);

        const readback = yield* readMailboxHealth(
          transport(yield* Schema.encodeEffect(Health.Output)(health)),
          recipientDid,
          "recipient"
        );

        const legacy = yield* readMailboxHealth(
          transport({ complete: true, quietUnacked: 0 }),
          recipientDid,
          "recipient"
        );

        expect(legacy).not.toHaveProperty("waitingSince");
        expect(legacy).not.toHaveProperty("newestWaitingAt");
        const pending = ["accepted", "queued", "delivered"].includes(state);

        const undelivered = state === "accepted" || state === "queued";
        expect(health.waitingSince).toBe(
          undelivered ? receipt.recordedAt : null
        );
        expect(readback.waitingSince).toBe(
          undelivered ? Date.parse(receipt.recordedAt ?? "") : null
        );
        expect(readback.newestWaitingAt).toBe(readback.waitingSince);
        expect(health.undelivered).toBe(undelivered ? 1 : 0);
        expect(health.oldestUndeliveredAt).toBe(
          undelivered ? receipt.recordedAt : undefined
        );
        expect(health.lease).toBeUndefined();
        expect(health.complete).toBe(!pending || input.declared);
        expect(health.quietUnacked).toBe(
          pending && input.declared && !intent.woke && input.kind !== "data"
            ? 1
            : 0
        );

        if (state === "accepted") {
          storage.sql.exec(
            "UPDATE messages SET value=json_remove(value,'$.admission.recordedAt','$.current.recordedAt','$.current.woke','$.admission.woke','$.current.wakeReason','$.admission.wakeReason')"
          );

          const unstamped = yield* nameHealth(storage.sql, params, operator, [
            operator,
          ]);

          expect(unstamped).toEqual({
            complete: false,
            quietUnacked: 0,
            retired: false,
            undelivered: 1,
          });
        }

        expect(health.oldestWake).toEqual(
          pending && input.declared && intent.woke
            ? {
                id: receipt.message.messageId,
                recordedAt: receipt.recordedAt,
                sender: senderDid,
                woke: true,
              }
            : undefined
        );
      }).pipe(Effect.scoped)
  );
}

it.effect.prop(
  "unacknowledged health keeps its 10000-row bound and reports truncation",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 10_001, minimum: 9999 })),
    Schema.Literals(["accepted", "queued", "delivered"]),
  ],
  ([count, state]) =>
    Effect.gen(function* proof() {
      const sample = yield* sealed();
      const storage = yield* testStore;

      const receipt = yield* Schema.decodeUnknownEffect(Defs.Receipt)({
        message: {
          messageId: sample.envelope.aad.messageId,
          senderDid,
        },
        recipientDid,
        recordedAt: "2026-10-11T00:00:00.000Z",
        seq: 1,
        state,
        wakeReason: "quiet",
        woke: false,
      });

      storage.sql.exec(
        "WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<?) INSERT INTO messages (sender,tid,value) SELECT ?,CAST(n AS TEXT),json_set(?,'$.admission.seq',n,'$.current.seq',n) FROM rows",
        count,
        senderDid,
        JSON.stringify({ admission: receipt, current: receipt })
      );

      const params = yield* Schema.decodeUnknownEffect(Health.Params)({
        name: "recipient",
        recipientDid,
      });

      const health = yield* nameHealth(storage.sql, params, operator, [
        operator,
      ]);

      expect(health.complete).toBe(count <= 10_000);
      expect(health.quietUnacked).toBe(Math.min(count, 10_000));
      expect(health.oldestWake).toBeUndefined();

      storage.sql.exec(
        "UPDATE messages SET value=json_set(value,'$.current.state','queued')"
      );
      storage.sql.exec(
        "WITH RECURSIVE extra(n) AS (SELECT ?+1 UNION ALL SELECT n+1 FROM extra WHERE n<10002) INSERT INTO messages(sender,tid,value) SELECT ?,CAST(n AS TEXT),json_set(?,'$.admission.seq',n,'$.current.seq',n,'$.current.state','queued') FROM extra",
        count,
        senderDid,
        JSON.stringify({ admission: receipt, current: receipt })
      );
      storage.sql.exec(
        "INSERT INTO metadata(key,value) VALUES('waitingListing',?)",
        JSON.stringify({ exceptions: [], listedAt: 0, throughSeq: 10_001 })
      );

      const beyond = yield* nameHealth(storage.sql, params, operator, [
        operator,
      ]);

      expect(beyond.waitingSince).toBe(receipt.recordedAt);
      storage.sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.seq',9007199254740992) WHERE json_extract(value,'$.admission.seq')=10002"
      );

      const {
        newestWaitingAt: _newest,
        waitingSince: _waiting,
        ...oldFields
      } = beyond;

      expect(
        yield* nameHealth(storage.sql, params, operator, [operator])
      ).toEqual(oldFields);
      storage.sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.seq',json_extract(value,'$.current.seq'),'$.current.state','accepted')"
      );
      storage.sql.exec(
        "UPDATE messages SET value=json_set(value,'$.current.state','delivered') WHERE json_extract(value,'$.admission.seq') IN (10000,10001)"
      );
      storage.sql.exec(
        "UPDATE messages SET value=json_set(value,'$.current.woke',json('true')) WHERE json_extract(value,'$.admission.seq')=10000"
      );
      storage.sql.exec(
        "UPDATE messages SET value=json_set(value,'$.current.state','queued','$.admission.seq',9007199254740991) WHERE json_extract(value,'$.admission.seq')=10002"
      );

      const bounded = yield* nameHealth(storage.sql, params, operator, [
        operator,
      ]);

      expect(bounded.waitingSince).toBe(receipt.recordedAt);
      expect(bounded.newestWaitingAt).toBe(receipt.recordedAt);
      expect(bounded.quietUnacked).toBe(9999);
      expect(bounded.oldestWakeSinceAck?.seq).toBe(10_000);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "encrypted routing intent survives admission and delivery; ack clears metadata without exposing content",
  [Inputs],
  ([input]) =>
    Effect.gen(function* proof() {
      const sample = yield* sealed();

      const docs = yield* documents(
        sample.keys.sender.publicKey,
        sample.keys.recipient.publicKey
      );

      const storage = yield* testStore;

      const sender = yield* MailboxHandlers.pipe(
        Effect.provide(
          handlersLayer.pipe(
            Layer.provide(unleasedSender),
            Layer.provide(storage.layer),
            Layer.provide(staticResolver(docs)),
            Layer.provide(Layer.succeed(Caller, { did: senderDid }))
          )
        )
      );

      const recipient = yield* MailboxHandlers.pipe(
        Effect.provide(
          handlersLayer.pipe(
            Layer.provide(unleasedSender),
            Layer.provide(storage.layer),
            Layer.provide(staticResolver(docs)),
            Layer.provide(Layer.succeed(Caller, { did: recipientDid }))
          )
        )
      );

      const leases = yield* LeaseAuthority.pipe(
        Effect.provide(leaseLayer.pipe(Layer.provide(storage.layer)))
      );

      yield* TestClock.setTime(1_791_676_800_000);

      const intent = wakeIntent(input.kind, input.primary, input.quiet);

      const admitted = yield* sender.send(
        input.declared
          ? { envelope: sample.envelope, ...intent }
          : { envelope: sample.envelope }
      );

      expect(admitted.receipt.woke).toBe(
        input.declared ? intent.woke : undefined
      );
      expect(admitted.receipt.wakeReason).toBe(
        input.declared ? intent.wakeReason : undefined
      );

      const lease = yield* leases.acquire(
        yield* Schema.decodeUnknownEffect(Acquire.Input)({
          did: recipientDid,
          expiresAt: DateTime.formatIso(
            DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 600_000)
          ),
          harness: {
            $type: "sh.mschf.ratking.runtime.lease#pi",
            paneId: "test-pane",
            sessionId: "test-session",
          },
        })
      );

      const fence = {
        generation: lease.generation,
        leaseId: lease.leaseId,
        message: admitted.receipt.message,
        recipientDid: lease.did,
      };

      yield* recipient.deliver(fence);

      const params = yield* Schema.decodeUnknownEffect(Health.Params)({
        name: "recipient",
        recipientDid,
      });

      const before = yield* nameHealth(storage.sql, params, operator, [
        operator,
      ]);

      expect(before.complete).toBe(input.declared);
      expect(before.quietUnacked).toBe(
        input.declared && !intent.woke && input.kind !== "data" ? 1 : 0
      );

      const wire = yield* Schema.encodeEffect(Health.Output)(before);

      const readback = yield* readMailboxHealth(
        transport(wire),
        recipientDid,
        "recipient"
      );

      const expiry = (yield* Clock.currentTimeMillis) + 300_000;

      expect(readback.lease?.expiresAt).toBe(expiry);

      if (wire.lease !== undefined) {
        const seconds = DateTime.formatIso(
          DateTime.makeUnsafe(Math.floor(expiry / 1000))
        );

        expect(
          yield* readMailboxHealth(
            transport({
              ...wire,
              lease: { ...wire.lease, expiresAt: seconds },
            }),
            recipientDid,
            "recipient"
          ).pipe(Effect.isFailure)
        ).toBe(true);
      }

      expect(before.waitingSince).toBeNull();
      expect(before.lease?.holder).toBe("test-session");
      expect(before.oldestWake?.id).toBe(
        input.declared && intent.woke
          ? admitted.receipt.message.messageId
          : undefined
      );
      expect(before.oldestWakeSinceAck?.seq).toBe(
        input.declared && intent.woke ? admitted.receipt.seq : undefined
      );
      expect(Object.keys(before).toSorted()).toEqual(
        input.declared && intent.woke
          ? [
              "complete",
              "lease",
              "newestWaitingAt",
              "oldestWake",
              "oldestWakeSinceAck",
              "quietUnacked",
              "retired",
              "undelivered",
              "waitingSince",
              "wakesSinceAck",
            ]
          : [
              "complete",
              "lease",
              "newestWaitingAt",
              "quietUnacked",
              "retired",
              "undelivered",
              "waitingSince",
            ]
      );
      expect(Object.keys(before.lease ?? {}).toSorted()).toEqual([
        "expiresAt",
        "generation",
        "holder",
        "pane",
      ]);

      if (before.oldestWake !== undefined) {
        expect(Object.keys(before.oldestWake).toSorted()).toEqual([
          "id",
          "recordedAt",
          "sender",
          "woke",
        ]);
      }

      expect(JSON.stringify(before)).not.toContain("ciphertext");
      expect(Object.keys(Health.Output.schema.fields).toSorted()).toEqual([
        "complete",
        "lastAck",
        "lastTurnStartedAt",
        "lease",
        "newestWaitingAt",
        "oldestUndeliveredAt",
        "oldestWake",
        "oldestWakeSinceAck",
        "quietUnacked",
        "retired",
        "undelivered",
        "waitingSince",
        "wakesSinceAck",
      ]);

      const denied = yield* nameHealth(storage.sql, params, recipientDid, [
        operator,
      ]).pipe(Effect.flip);

      expect(denied.error).toBe("Forbidden");

      yield* TestClock.adjust(181_000);
      yield* recipient.ack(fence);

      const after = yield* nameHealth(storage.sql, params, operator, [
        operator,
      ]);

      expect(after.oldestWake).toBeUndefined();
      expect(after.quietUnacked).toBe(0);
      expect(after.lastAck).toBe("2026-10-11T00:03:01.000Z");
      expect(after.lease).toEqual(before.lease);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "the oldest wake since the last ack ignores earlier unacked mail in every pending state",
  [
    Schema.Literals(["accepted", "queued", "delivered"]),
    Schema.Literals(["accepted", "queued", "delivered"]),
    Schema.Boolean,
  ],
  ([before, after, acked]) =>
    Effect.gen(function* proof() {
      const sample = yield* sealed();
      const storage = yield* testStore;

      const insert = (id: string, state: string, recordedAt: string) =>
        Effect.gen(function* put() {
          const receipt = yield* Schema.decodeUnknownEffect(Defs.Receipt)({
            message: { messageId: id, senderDid },
            recipientDid,
            recordedAt,
            seq: 1,
            state,
            wakeReason: "primary",
            woke: true,
          });

          storage.sql.exec(
            "INSERT INTO messages (sender,tid,value) VALUES (?,?,?)",
            senderDid,
            id,
            JSON.stringify({
              admission: { ...receipt, state: "accepted" },
              current: receipt,
            })
          );
        });

      yield* insert(
        sample.envelope.aad.messageId,
        before,
        "2026-10-11T00:00:00.000Z"
      );

      if (acked) {
        yield* insert("2222222222222", "acked", "2026-10-11T01:00:00.000Z");
      }

      yield* insert("3333333333333", after, "2026-10-11T02:00:00.000Z");

      const params = yield* Schema.decodeUnknownEffect(Health.Params)({
        name: "recipient",
        recipientDid,
      });

      const health = yield* nameHealth(storage.sql, params, operator, [
        operator,
      ]);

      expect(health.oldestWake?.recordedAt).toBe("2026-10-11T00:00:00.000Z");
      expect(health.oldestWakeSinceAck?.recordedAt).toBe(
        acked ? "2026-10-11T02:00:00.000Z" : "2026-10-11T00:00:00.000Z"
      );
      expect(health.wakesSinceAck).toBe(acked ? 1 : 2);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 9 } }
);

it.effect("a reader that acked everything has no wake since the ack", () =>
  Effect.gen(function* proof() {
    const sample = yield* sealed();
    const storage = yield* testStore;

    const insert = (id: string, state: string, recordedAt: string) =>
      Effect.gen(function* put() {
        const receipt = yield* Schema.decodeUnknownEffect(Defs.Receipt)({
          message: { messageId: id, senderDid },
          recipientDid,
          recordedAt,
          seq: 1,
          state,
          wakeReason: "primary",
          woke: true,
        });

        storage.sql.exec(
          "INSERT INTO messages (sender,tid,value) VALUES (?,?,?)",
          senderDid,
          id,
          JSON.stringify({
            admission: { ...receipt, state: "accepted" },
            current: receipt,
          })
        );
      });

    yield* insert(
      sample.envelope.aad.messageId,
      "queued",
      "2026-10-11T00:00:00.000Z"
    );

    yield* insert("2222222222222", "acked", "2026-10-11T01:00:00.000Z");

    const params = yield* Schema.decodeUnknownEffect(Health.Params)({
      name: "recipient",
      recipientDid,
    });

    const health = yield* nameHealth(storage.sql, params, operator, [operator]);

    expect(health.oldestWake?.recordedAt).toBe("2026-10-11T00:00:00.000Z");
    expect(health.oldestWakeSinceAck).toBeUndefined();
    expect(health.wakesSinceAck).toBe(0);
  }).pipe(Effect.scoped)
);
