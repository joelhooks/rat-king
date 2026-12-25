import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxHandlers } from "@rat-king/lexicon/mailbox-handlers";
import * as List from "@rat-king/lexicon/mailbox.list";
import * as Page from "@rat-king/lexicon/mailbox.listPage";
import { assertTestCoverage, testPaths } from "@xstate/test/paths";
import { Effect, FiberSet, Layer, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { pendingSnapshot } from "../src/agent-snapshot.ts";
import { staticResolver } from "../src/auth.ts";
import { pendingPush, registerDevice } from "../src/device.ts";
import { listPage } from "../src/inbox-page.ts";
import { delivery } from "../src/lifecycle.ts";
import type { DeliveryCommand } from "../src/lifecycle.ts";
import {
  Caller,
  deliverMessage,
  handlersLayer,
  transitionMessage,
} from "../src/mailbox.ts";
import { redeliver } from "../src/redelivery.ts";
import { MailboxStore } from "../src/store.ts";
import type { Message, Transaction } from "../src/store.ts";
import { tid } from "../src/tid.ts";
import { testStoreFor, unleasedSender } from "./helpers.ts";
import {
  alpha,
  did,
  envelope,
  epoch,
  integer,
  iso,
  receipt,
  serial,
} from "./mailbox-rule-inputs.ts";

const sender = "did:web:sender.example.invalid";

const recipient = "did:web:recipient.example.invalid";

const store = testStoreFor(recipient);

const baseEnvelope = (at: number, n: number, expiry?: number) => {
  const route = {
    messageId: tid(at, n),
    recipientDid: recipient,
    recipientKeyId: `${recipient}#enc`,
    senderDid: sender,
  };

  return {
    aad: expiry === undefined ? route : { ...route, expiresAt: iso(expiry) },
    ciphertext: { $bytes: "AQ==" },
    enc: { $bytes: "Ag==" },
    suite: { aeadId: 2, kdfId: 1, kemId: 16 },
    version: 1,
  };
};

const fixture = (
  state: string,
  at: number,
  n: number,
  expiry?: number
): Message => {
  const box = envelope(baseEnvelope(at, n, expiry));

  const current = receipt({
    message: { messageId: box.aad.messageId, senderDid: sender },
    recipientDid: recipient,
    recordedAt: iso(at),
    seq: n,
    state,
  });

  return {
    admission: { ...current, state: "accepted" },
    canonicalBytes: `example-${n}`,
    current,
    envelope: box,
  };
};

const put = (tx: Transaction, message: Message) => {
  tx.append({
    $type: "sh.mschf.ratking.defs#messageEvent",
    envelope: message.envelope,
    receipt: message.current,
    seq: message.current.seq,
  });
  tx.put(message);
};

const install = (
  message: Message,
  action: (tx: Transaction) => Defs.ReceiptValue
) =>
  Effect.gen(function* installed() {
    const storage = yield* store;
    const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));
    yield* service.transaction((tx) => {
      put(tx, message);
    });

    return yield* service.transaction(action);
  }).pipe(Effect.scoped);

const deliveryEdges: Record<
  Defs.DeliveryStateKnown,
  Partial<Record<DeliveryCommand, Defs.DeliveryStateKnown>>
> = {
  accepted: {
    expire: "expired",
    fail: "failed",
    operatorRead: "acked",
    queue: "queued",
  },
  acked: {},
  delivered: {
    ack: "acked",
    expire: "expired",
    fail: "failed",
    inject: "delivered",
    operatorRead: "acked",
  },
  expired: {},
  failed: {},
  queued: {
    expire: "expired",
    fail: "failed",
    inject: "delivered",
    operatorRead: "acked",
  },
};

const probeCommands: Record<DeliveryCommand, true> = {
  ack: true,
  expire: true,
  fail: true,
  inject: true,
  operatorRead: true,
  queue: true,
};

const isCommand = (type: string): type is DeliveryCommand =>
  Object.hasOwn(probeCommands, type);

it.effect(
  "walks every delivery edge and observes a typed refusal for every disallowed command",
  () =>
    Effect.gen(function* deliveryPaths() {
      const runPromise = yield* FiberSet.makeRuntimePromise();

      const states = [
        "accepted",
        "acked",
        "delivered",
        "expired",
        "failed",
        "queued",
      ] as const;

      const commands = Object.keys(probeCommands).filter(isCommand);
      expect(Object.keys(delivery.states).toSorted()).toEqual(states);

      const observed = new Set<string>();
      const at = 1000;

      const step = Effect.fnUntraced(function* applyCommand(
        message: Message,
        type: string
      ) {
        const { current } = message;

        if (!Defs.isDeliveryStateKnown(current.state) || !isCommand(type)) {
          throw new Error(
            `Unexpected delivery observation: ${current.state}:${type}`
          );
        }

        const expected = deliveryEdges[current.state][type];
        const label = `${current.state}:${type}`;

        expect(
          delivery
            .resolveState({ context: {}, value: current.state })
            .can({ type }),
          label
        ).toBe(expected !== undefined);

        const result = yield* install(message, (tx) =>
          transitionMessage(tx, message, type, at + current.seq)
        ).pipe(Effect.result);

        observed.add(label);

        if (expected === undefined) {
          if (Result.isSuccess(result)) {
            throw new Error(`Expected a typed refusal: ${label}`);
          }

          expect(result.failure._tag, label).toBe("XrpcFailure");
          expect(result.failure, label).toMatchObject({
            error: "InvalidTransition",
            status: 400,
          });

          return message;
        }

        if (Result.isFailure(result)) {
          throw result.failure;
        }

        const expectedReceipt =
          current.state === expected
            ? current
            : {
                ...current,
                recordedAt: iso(at + current.seq),
                seq: at + current.seq,
                state: expected,
              };

        expect(result.success, label).toEqual(expectedReceipt);

        return { ...message, current: result.success };
      });

      const walkDelivery = testPaths<typeof delivery>;

      const { coverage } = yield* Effect.promise(
        walkDelivery.bind(undefined, delivery, {
          checkUnhandled: probeCommands,
          limit: 64,
          pathGenerator: "edges",
          reachable: states,
          serializeState: ({ value }) => value,
          sut: {
            create() {
              let message = fixture("accepted", at, 1);

              return {
                read: () => message.current.state,
                // @effect-diagnostics-next-line asyncFunction:off -- XState awaits this adapter into the Effect test scope.
                async send({ type }) {
                  message = await runPromise(step(message, type));
                },
              };
            },
            projectModel: ({ value }) => value,
          },
        })
      );

      assertTestCoverage(coverage, {
        stateNodes: 1,
        sutComparisons: 14,
        transitions: 1,
        unknown: "fail",
      });
      expect(coverage.transitions.covered).toHaveLength(13);

      const terminalStates = ["acked", "expired", "failed"] as const;

      for (const value of terminalStates) {
        expect(delivery.resolveState({ context: {}, value }).status).toBe(
          "done"
        );
      }

      yield* Effect.forEach(
        terminalStates.flatMap((state) =>
          commands.map((command) => ({ command, state }))
        ),
        ({ state, command }) => step(fixture(state, at, 1), command),
        { discard: true }
      );

      expect([...observed].toSorted()).toEqual(
        states
          .flatMap((state) => commands.map((command) => `${state}:${command}`))
          .toSorted()
      );
    })
);

const deliver = (message: Message, at: number) =>
  install(message, (tx) =>
    deliverMessage(tx, sender, message.envelope.aad.messageId, at)
  );

it.effect.prop(
  "a delivery at the exact expiry settles expired instead of injecting",
  [
    epoch,
    integer(1, 200),
    Schema.Literals(["accepted", "queued", "delivered"]),
  ],
  ([now, n, state]) =>
    Effect.gen(function* atExpiry() {
      const message = fixture(state, now - 1, n, now);
      const result = yield* deliver(message, now);
      expect(result).toMatchObject({
        recordedAt: iso(now),
        seq: now,
        state: "expired",
      });
    })
);

it.effect.prop(
  "a queued delivery one millisecond before expiry still injects",
  [epoch, integer(1, 200)],
  ([now, n]) =>
    Effect.gen(function* beforeExpiry() {
      const result = yield* deliver(
        fixture("queued", now - 1, n, now + 1),
        now
      );

      expect(result).toMatchObject({
        recordedAt: iso(now),
        seq: now,
        state: "delivered",
      });
    })
);

it.effect.prop(
  "delivery never infers a sender expiry from the age of an old TID",
  [epoch, integer(1, 100), integer(1, 200)],
  ([now, days, n]) =>
    Effect.gen(function* noExpiry() {
      const box = fixture("accepted", now - days * 86_400_000, n);
      const result = yield* deliver(box, now);
      expect(result).toMatchObject({ seq: now + 1, state: "delivered" });
    })
);

it.effect.prop(
  "delivery leaves an acknowledged or already expired receipt unchanged",
  [epoch, integer(1, 200), Schema.Literals(["acked", "expired"])],
  ([now, n, state]) =>
    Effect.gen(function* terminalReceipt() {
      const box = fixture(state, now, n, now);
      expect(yield* deliver(box, now + 1)).toEqual(box.current);
    })
);

it.effect.prop(
  "a delivered message without a reached deadline can be reinjected idempotently",
  [epoch, integer(1, 200), serial],
  ([at, n, gap]) =>
    Effect.gen(function* repeatDelivery() {
      const message = fixture("delivered", at, n, at + gap + 1);
      expect(yield* deliver(message, at + gap)).toEqual(message.current);
    })
);

it.effect.prop(
  "the application cannot advance an unknown open-enum receipt state",
  [epoch, integer(1, 200), alpha],
  ([now, n, label]) =>
    Effect.gen(function* unknownState() {
      const message = fixture(`future-${label}`, now, n);

      const result = yield* install(message, (tx) =>
        transitionMessage(tx, message, "queue", now + 1)
      ).pipe(Effect.result);

      expect(result).toMatchObject({ failure: { error: "InvalidTransition" } });
    })
);

it.effect.prop(
  "a terminal transition carries caller-supplied detail and retains admission identity",
  [epoch, integer(1, 200), alpha],
  ([at, n, label]) =>
    Effect.gen(function* terminalDetail() {
      const message = fixture("queued", at, n);
      const detail = `test-${label}`;

      const result = yield* install(message, (tx) =>
        transitionMessage(tx, message, "fail", at + 1, detail)
      );

      expect(result).toMatchObject({
        detail,
        message: message.current.message,
        recipientDid: recipient,
        recordedAt: iso(at + 1),
        state: "failed",
      });
    })
);

it.effect.prop(
  "redelivery excludes exactly expired rows while keeping unexpired and undated rows",
  [epoch, integer(1, 200)],
  ([now, lag]) =>
    Effect.gen(function* pendingReplays() {
      const storage = yield* store;
      const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));
      const expired = fixture("delivered", now - lag, 1, now);
      const live = fixture("delivered", now - lag, 2, now + 1);
      const undated = fixture("delivered", now - lag, 3);

      const events = yield* service.transaction((tx) => {
        for (const item of [expired, live, undated]) {
          put(tx, item);
        }

        redeliver(tx, now);

        return tx.events(3, tx.watermark(), 10);
      });

      expect(events).toMatchObject([
        { receipt: { message: { messageId: live.envelope.aad.messageId } } },
        { receipt: { message: { messageId: undated.envelope.aad.messageId } } },
      ]);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "redelivery appends a new event sequence without changing the delivered receipt",
  [epoch, integer(1, 200)],
  ([now, n]) =>
    Effect.gen(function* receiptReplay() {
      const storage = yield* store;
      const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));
      const message = fixture("delivered", now, n);

      const result = yield* service.transaction((tx) => {
        put(tx, message);
        redeliver(tx, now + 1);

        return {
          events: tx.events(n, tx.watermark(), 10),
          stored: tx.get(sender, message.envelope.aad.messageId),
        };
      });

      expect(result.stored?.current).toEqual(message.current);
      expect(result.events).toMatchObject([
        { previousSeq: n, receipt: message.current, seq: now + 1 },
      ]);
    }).pipe(Effect.scoped)
);

const deliveryLog = Effect.fnUntraced(function* deliveryLog(
  at: number,
  repeats: number
) {
  const storage = yield* store;
  const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));
  const admitted = fixture("accepted", at, 1);
  const { messageId } = admitted.envelope.aad;

  const log = yield* service.transaction((tx) => {
    put(tx, admitted);

    for (let n = 1; n <= repeats; n += 1) {
      deliverMessage(tx, sender, messageId, at + n);
      redeliver(tx, at + n + 1);
    }

    const throughSeq = tx.watermark();

    return { events: tx.events(0, throughSeq, 100), throughSeq };
  });

  return { admitted, ...(yield* Schema.encodeEffect(List.Output)(log)) };
});

it.effect.prop(
  "a snapshot verifies linked gaps across pages, cached overlap and a return to contiguous numbering",
  [epoch, integer(2, 500)],
  ([at, gap]) =>
    Effect.gen(function* linked() {
      const attention = {
        $type: "sh.mschf.ratking.attention.receipt",
        operation: "putStatus",
      };

      const first = { ...attention, seq: 1 };
      const anchor = { ...attention, previousSeq: first.seq, seq: at };
      const next = { ...attention, previousSeq: at, seq: at + gap };
      const last = { ...attention, seq: next.seq + 1 };
      const cache = {};

      const read = (events: readonly unknown[], throughSeq: number) =>
        pendingSnapshot(
          recipient,
          () => Effect.succeed({ events, throughSeq }),
          cache
        );

      expect(yield* read([first, anchor], at)).toEqual([]);
      expect(yield* read([next, last], last.seq).pipe(Effect.isFailure)).toBe(
        true
      );
      expect(yield* read([anchor, last], last.seq).pipe(Effect.isFailure)).toBe(
        true
      );
      expect(
        yield* read(
          [anchor, { ...next, previousSeq: first.seq }, last],
          last.seq
        ).pipe(Effect.isFailure)
      ).toBe(true);
      expect(
        yield* pendingSnapshot(
          recipient,
          (cursor, after) => {
            expect(after).toBe(at - 1);

            return Effect.succeed(
              cursor === undefined
                ? { cursor: "next", events: [anchor], throughSeq: last.seq }
                : { events: [next, last], throughSeq: last.seq }
            );
          },
          cache
        )
      ).toEqual([]);
    })
);

it.effect.prop(
  "a complete paged SQLite log folds repeated deliveries once at the original admission time",
  [epoch, integer(1, 8), serial],
  ([at, repeats, split]) =>
    Effect.gen(function* complete() {
      const { admitted, events, throughSeq } = yield* deliveryLog(at, repeats);
      const cut = 1 + (split % (events.length - 1));

      const pending = yield* pendingSnapshot(recipient, (cursor) =>
        Effect.succeed(
          cursor === undefined
            ? { cursor: "next", events: events.slice(0, cut), throughSeq }
            : { events: events.slice(cut), throughSeq }
        )
      );

      expect(pending).toMatchObject([
        { admittedAt: iso(at), envelope: admitted.envelope },
      ]);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "a warm agent reads one overlapping event and the suffix, never commits a partial page or trusts a replaced frontier",
  [epoch, integer(2, 8), serial],
  ([at, repeats, split]) =>
    Effect.gen(function* warm() {
      const { events, throughSeq } = yield* deliveryLog(at, repeats);
      const cut = 1 + (split % (events.length - 1));
      const cache = {};

      const changed = events.slice(0, cut).map((row) => ({
        ...row,
        previousSeq: 0,
      }));

      const position = (index: number) =>
        Schema.decodeUnknownSync(Schema.Int)(events.at(index)?.seq);

      const frontier = position(cut - 1);

      const read = (tail: typeof events, through: number) =>
        pendingSnapshot(
          recipient,
          (_cursor, after) =>
            Effect.succeed({
              events: tail.filter(
                (row) => Schema.decodeUnknownSync(Schema.Int)(row.seq) > after
              ),
              throughSeq: through,
            }),
          cache
        );

      const expected = yield* read(events.slice(0, cut), frontier);
      expect(
        yield* read(events.slice(0, -1), throughSeq).pipe(Effect.isFailure)
      ).toBe(true);
      expect(yield* read(changed, frontier).pipe(Effect.isFailure)).toBe(true);
      expect(
        yield* read(
          events.slice(0, cut - 1),
          cut === 1 ? 0 : position(cut - 2)
        ).pipe(Effect.isFailure)
      ).toBe(true);
      const starts: number[] = [];

      const actual = yield* pendingSnapshot(
        recipient,
        (_cursor, after) => {
          starts.push(after);

          return Effect.succeed({ events: events.slice(cut - 1), throughSeq });
        },
        cache
      );

      expect(starts).toEqual([frontier - 1]);
      expect(actual).toEqual(expected);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "a gap in the SQLite log cannot authorize reconciliation",
  [epoch, integer(1, 8), serial],
  ([at, repeats, offset]) =>
    Effect.gen(function* gap() {
      const { events, throughSeq } = yield* deliveryLog(at, repeats);
      const missing = offset % (events.length - 1);
      expect(
        yield* pendingSnapshot(recipient, () =>
          Effect.succeed({
            events: events.filter((_, index) => index !== missing),
            throughSeq,
          })
        ).pipe(Effect.flip)
      ).toMatchObject({ operation: "list" });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "a wrong event or receipt number invalidates an otherwise full snapshot",
  [epoch, Schema.Boolean],
  ([at, changeEvent]) =>
    Effect.gen(function* wrongSequence() {
      const { events, throughSeq } = yield* deliveryLog(at, 2);

      const queued = yield* Schema.decodeUnknownEffect(Defs.ReceiptEvent)(
        events[1]
      );

      const wrong = yield* Schema.encodeEffect(Defs.ReceiptEvent)({
        ...queued,
        receipt: { ...queued.receipt, seq: queued.seq - 1 },
      });

      const rows = changeEvent
        ? events.map((row, index) =>
            index === events.length - 1 ? { ...row, seq: throughSeq - 1 } : row
          )
        : events.with(1, {
            ...wrong,
            $type: "sh.mschf.ratking.defs#receiptEvent",
          });

      const page = { events: rows, throughSeq };
      yield* Schema.decodeUnknownEffect(List.Output)(page);
      expect(
        yield* pendingSnapshot(recipient, () => Effect.succeed(page)).pipe(
          Effect.flip
        )
      ).toMatchObject({ operation: "list" });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 10 } }
);

it.effect.prop(
  "a truncated final page cannot authorize reconciliation even when every visible row is valid",
  [epoch, integer(1, 8), serial],
  ([at, repeats, offset]) =>
    Effect.gen(function* truncated() {
      const { events, throughSeq } = yield* deliveryLog(at, repeats);
      const cut = offset % events.length;
      expect(
        yield* pendingSnapshot(recipient, () =>
          Effect.succeed({ events: events.slice(0, cut), throughSeq })
        ).pipe(Effect.flip)
      ).toMatchObject({ operation: "list" });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "pages must retain the first watermark even if all events through it are present",
  [epoch, integer(1, 8)],
  ([at, repeats]) =>
    Effect.gen(function* drift() {
      const { events, throughSeq } = yield* deliveryLog(at, repeats);
      expect(
        yield* pendingSnapshot(recipient, (cursor) =>
          Effect.succeed(
            cursor === undefined
              ? { cursor: "next", events: events.slice(0, 1), throughSeq }
              : { events: events.slice(1), throughSeq: throughSeq + 1 }
          )
        ).pipe(Effect.flip)
      ).toMatchObject({ operation: "list" });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "an unknown event at the next sequence is not an ignorable attention receipt",
  [epoch],
  ([at]) =>
    Effect.gen(function* unknown() {
      const { events, throughSeq } = yield* deliveryLog(at, 1);

      const page = {
        events: [
          ...events,
          { $type: "example.future.event", seq: throughSeq + 1 },
        ],
        throughSeq: throughSeq + 1,
      };

      yield* Schema.decodeUnknownEffect(List.Output)(page);
      expect(
        yield* pendingSnapshot(recipient, () => Effect.succeed(page)).pipe(
          Effect.flip
        )
      ).toMatchObject({ operation: "list" });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "a repeated admission must echo the delivered receipt and the entire envelope",
  [epoch, Schema.Literals(["receipt", "envelope", "sequence", "fresh"])],
  ([at, change]) =>
    Effect.gen(function* altered() {
      const { events, throughSeq } = yield* deliveryLog(at, 2);

      const last = yield* Schema.decodeUnknownEffect(Defs.MessageEvent)(
        events.at(-1)
      );

      const replacement = {
        ...last,
        envelope:
          change === "envelope"
            ? { ...last.envelope, ciphertext: Uint8Array.of(99) }
            : last.envelope,
        receipt: {
          ...last.receipt,
          recordedAt:
            change === "receipt" ? iso(at + 100) : last.receipt.recordedAt,
          seq: {
            envelope: last.receipt.seq,
            fresh: throughSeq,
            receipt: last.receipt.seq,
            sequence: last.receipt.seq - 1,
          }[change],
        },
      };

      const wire = yield* Schema.encodeUnknownEffect(Defs.MessageEvent)(
        replacement
      );

      const page = { events: [...events.slice(0, -1), wire], throughSeq };
      yield* Schema.decodeUnknownEffect(List.Output)(page);
      expect(
        yield* pendingSnapshot(recipient, () => Effect.succeed(page)).pipe(
          Effect.flip
        )
      ).toMatchObject({ operation: "list" });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "redelivery can use the last safe event sequence but refuses the next without appending",
  [epoch, serial],
  ([now, n]) =>
    Effect.gen(function* sequenceCeiling() {
      const storage = yield* store;
      const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));
      const limit = Number.MAX_SAFE_INTEGER;
      const message = fixture("delivered", now + n, limit - 1);

      yield* service.transaction((tx) => {
        put(tx, message);
        redeliver(tx, now + n);
      });
      expect(yield* service.transaction((tx) => tx.watermark())).toBe(limit);

      const result = yield* service
        .transaction((tx) => {
          redeliver(tx, now + n);
        })
        .pipe(Effect.result);

      expect(result).toMatchObject({
        failure: { error: "MailboxUnavailable", message: "Sequence exhausted" },
      });
      expect(yield* service.transaction((tx) => tx.watermark())).toBe(limit);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 12 } }
);

it.prop(
  "envelope wire decoding retains a declared expiry and never invents one when omitted",
  [epoch, integer(1, 200), Schema.Boolean],
  ([at, n, expiring]) => {
    const expires = at + n;
    const wire = baseEnvelope(at, n, expiring ? expires : undefined);
    const decoded = envelope(wire);
    expect(decoded.aad.expiresAt).toBe(expiring ? iso(expires) : undefined);
  }
);

it.effect.prop(
  "admission refuses an unknown envelope version before looking up recipient keys",
  [epoch, integer(2, 200)],
  ([now, version]) =>
    Effect.gen(function* unsupportedVersion() {
      const storage = yield* store;

      const handlers = yield* MailboxHandlers.pipe(
        Effect.provide(
          handlersLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                storage.layer,
                staticResolver([]),
                unleasedSender,
                Layer.succeed(Caller, { did: sender })
              )
            )
          )
        )
      );

      const result = yield* handlers
        .send({ envelope: envelope({ ...baseEnvelope(now, 1), version }) })
        .pipe(Effect.result);

      expect(result).toMatchObject({
        failure: { error: "UnsupportedEnvelope" },
      });
    }).pipe(Effect.scoped)
);

const decodeEnvelope = Schema.decodeUnknownOption(Defs.EncryptedEnvelope);

it.prop(
  "an empty wrapped ciphertext or encapsulation does not decode as an envelope",
  [epoch, integer(1, 200), Schema.Literals(["ciphertext", "enc"])],
  ([at, n, field]) => {
    expect(
      decodeEnvelope({ ...baseEnvelope(at, n), [field]: { $bytes: "" } })._tag
    ).toBe("None");
  }
);

it.prop(
  "invalid AAD message IDs cannot reach expiry or routing decisions",
  [epoch, integer(1, 200), alpha],
  ([at, n, label]) => {
    const wire = baseEnvelope(at, n);
    expect(
      decodeEnvelope({
        ...wire,
        aad: { ...wire.aad, messageId: `invalid-${label}` },
      })._tag
    ).toBe("None");
  }
);

const page = Schema.decodeUnknownSync(Page.Params);

it.effect.prop(
  "incremental pages refuse a simultaneous before position even when both are valid",
  [integer(1, 8000), integer(1, 8000)],
  ([afterSeq, beforeSeq]) =>
    Effect.gen(function* cursorAmbiguity() {
      const storage = yield* store;

      const result = yield* listPage(
        page({ afterSeq, beforeSeq, recipientDid: recipient }),
        recipient
      ).pipe(Effect.provide(storage.layer), Effect.result);

      expect(result).toMatchObject({ failure: { error: "InvalidCursor" } });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "opening a snapshot for a different cell fails even when caller equals the requested recipient",
  [serial],
  ([n]) =>
    Effect.gen(function* wrongCell() {
      const storage = yield* store;
      const other = did(n);

      const result = yield* listPage(page({ recipientDid: other }), other).pipe(
        Effect.provide(storage.layer),
        Effect.result
      );

      expect(result).toMatchObject({ failure: { error: "Forbidden" } });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "incremental pages identify the last emitted event rather than the lookahead or watermark",
  [epoch, integer(1, 6), integer(1, 4)],
  ([now, n, limit]) =>
    Effect.gen(function* nextIncrement() {
      const storage = yield* store;
      const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));
      const end = n + limit + 1;
      yield* service.transaction((tx) => {
        for (let seq = 1; seq <= end; seq += 1) {
          put(tx, fixture("accepted", now + seq, seq));
        }
      });

      const result = yield* listPage(
        page({ afterSeq: n, limit, recipientDid: recipient }),
        recipient
      ).pipe(Effect.provide(storage.layer));

      expect(result.events.map(({ seq }) => seq)).toEqual(
        Array.from({ length: limit }, (_, i) => n + i + 1)
      );
      expect(result).toMatchObject({ latestSeq: end, nextAfterSeq: end - 1 });
    }).pipe(Effect.scoped)
);

const pushOperator = "did:web:push-operator.example.invalid";

const register = (token: string) =>
  JSON.stringify({ did: recipient, environment: "sandbox", token });

it.effect.prop(
  "device registration rejects odd-length hex rather than rounding a half-byte",
  [integer(1, 254)],
  ([n]) =>
    Effect.gen(function* oddToken() {
      const storage = yield* store;

      const result = yield* registerDevice(
        storage.sql,
        recipient,
        recipient,
        register(`${"ab".repeat(n)}c`)
      ).pipe(Effect.result);

      expect(result).toMatchObject({ failure: { error: "InvalidRequest" } });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a retired name cannot register a new push destination despite matching its identity",
  [epoch, serial],
  ([now, n]) =>
    Effect.gen(function* retiredDevice() {
      const storage = yield* store;
      const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));
      yield* service.transaction((tx) => {
        tx.setRetirement({ by: did(n), name: "recipient", retiredAt: now });
      });

      const result = yield* registerDevice(
        storage.sql,
        recipient,
        recipient,
        register("AB")
      ).pipe(Effect.result);

      expect(result).toMatchObject({ failure: { error: "Forbidden" } });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "push projection skips a newer message at its exact expiry and selects older live mail",
  [epoch, integer(1, 200)],
  ([now, offset]) =>
    Effect.gen(function* pushExpiry() {
      const storage = yield* store;
      const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));
      const active = fixture("accepted", now - offset - 1, 1, now + 1);
      yield* service.transaction((tx) => {
        put(tx, active);
        put(tx, fixture("accepted", now - offset, 2, now));
      });
      yield* registerDevice(storage.sql, recipient, recipient, register("aB"));
      yield* TestClock.setTime(now);

      const output = yield* pendingPush(storage.sql, pushOperator, [
        pushOperator,
      ]);

      expect(output).toMatchObject({
        notice: {
          admissionSeq: 1,
          messageId: active.envelope.aad.messageId,
          token: "ab",
        },
      });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a quiet admission cannot be selected for push even if it is the newest receipt",
  [epoch, integer(1, 200)],
  ([now, n]) =>
    Effect.gen(function* quietPush() {
      const storage = yield* store;
      const service = yield* MailboxStore.pipe(Effect.provide(storage.layer));
      const live = fixture("accepted", now, n);
      const quiet = fixture("accepted", now + 1, n + 1);
      yield* service.transaction((tx) => {
        put(tx, live);
        put(tx, { ...quiet, admission: { ...quiet.admission, woke: false } });
      });
      yield* registerDevice(storage.sql, recipient, recipient, register("ab"));
      yield* TestClock.setTime(now + 2);

      const output = yield* pendingPush(storage.sql, pushOperator, [
        pushOperator,
      ]);

      expect(output).toMatchObject({
        notice: { messageId: live.envelope.aad.messageId },
      });
    }).pipe(Effect.scoped)
);
