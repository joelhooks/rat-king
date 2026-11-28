import { it } from "@effect/vitest";
import { DateTime, Effect, Schema, Stream } from "effect";
import { expect } from "vitest";

import {
  commsSources,
  countFrames,
  doneBar,
} from "../../../stacks/nest/comms.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";
import {
  decodeTrafficLine,
  deliveredRecipients,
  usageWindow,
} from "../../../stacks/nest/usage.ts";
import type { TrafficEvent } from "../../../stacks/nest/usage.ts";
import { day, epoch, integer, positive } from "./nest-rule-generators.ts";

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const receipt = (at: number, path?: string, status?: string) => ({
  kind: "receipt" as const,
  line: JSON.stringify({
    at: iso(at),
    fallback: status === undefined ? undefined : { status },
    path,
  }),
});

const quarantine = { kind: "quarantine" as const };

const frames = (
  cut: number,
  values: readonly (ReturnType<typeof receipt> | typeof quarantine)[]
) => countFrames(Stream.fromIterable(values), cut);

it.effect.prop(
  "comms excludes receipts exactly at the lower cutoff",
  [epoch, positive],
  ([cut, delta]) =>
    Effect.gen(function* cutoff() {
      const result = yield* frames(cut, [
        receipt(cut - delta),
        receipt(cut),
        receipt(cut + delta),
      ]);

      expect(result.sent).toBe(1);
    })
);

it.effect.prop(
  "only an intercom fallback with failed status counts as lost",
  [epoch, positive],
  ([cut, offset]) =>
    Effect.gen(function* failedFallback() {
      const at = cut + offset;

      const result = yield* frames(cut, [
        receipt(at, "intercom-fallback", "failed"),
        receipt(at, "intercom-fallback", "ok"),
        receipt(at, "rat-king", "failed"),
        receipt(at),
      ]);

      expect(result).toEqual({
        fallbacks: 2,
        lost: 1,
        quarantined: 0,
        sent: 4,
      });
    })
);

it.effect.prop(
  "a fallback without a status is counted as a fallback, not confirmed lost",
  [epoch, positive],
  ([cut, delta]) =>
    Effect.gen(function* unclassifiedFallback() {
      const stats = yield* frames(cut, [
        receipt(cut + delta, "intercom-fallback"),
      ]);

      expect(stats).toEqual({ fallbacks: 1, lost: 0, quarantined: 0, sent: 1 });
    })
);

it.effect.prop(
  "quarantines count independently of the cutoff and never inflate send totals",
  [epoch, integer(1, 20)],
  ([cut, n]) =>
    Effect.gen(function* quarantineCounts() {
      const result = yield* frames(cut, [
        receipt(cut - day),
        ...Array.from({ length: n }, () => quarantine),
        receipt(cut + day),
      ]);

      expect(result).toEqual({
        fallbacks: 0,
        lost: 0,
        quarantined: n,
        sent: 1,
      });
    })
);

it.effect.prop(
  "one malformed receipt makes the comms measurement fail rather than certify a partial count",
  [epoch, positive, Schema.Boolean],
  ([cut, id, brokenJson]) =>
    Effect.gen(function* malformedReceipt() {
      const line = brokenJson
        ? `{incomplete-${id}`
        : JSON.stringify({ at: id });

      const error = yield* Effect.flip(
        frames(cut, [receipt(cut + id), { kind: "receipt", line }])
      );

      expect(error._tag).toBe("SchemaError");
    })
);

const count = (lost: number, others: number) => ({
  fallbacks: others,
  lost,
  quarantined: others,
  sent: others,
});

it.prop(
  "done bar depends on loss on each configured host, not volume or successful fallbacks",
  [integer(0, 5), integer(0, 5), positive],
  ([local, remote, other]) => {
    expect(doneBar(count(local, other), count(remote, other))).toBe(
      local + remote === 0
    );
  }
);

it.prop(
  "an unconfigured remote contributes neither a source nor a loss requirement",
  [positive, Schema.Boolean],
  ([id, loss]) => {
    const local = {
      quarantine: `/fixture/${id}/quarantine`,
      receipts: `/fixture/${id}/receipts`,
    };

    expect(commsSources({ local })).toEqual([local]);
    expect(doneBar(count(loss ? 1 : 0, id), null)).toBe(!loss);
  }
);

it.prop(
  "comms keeps the configured remote source distinct and does not reorder it ahead of local",
  [positive, positive],
  ([localId, remoteId]) => {
    const local = {
      quarantine: `/fixture/local/${localId}/quarantine`,
      receipts: `/fixture/local/${localId}/receipts`,
    };

    const remote = {
      quarantine: `/fixture/remote/${remoteId}/quarantine`,
      receipts: `/fixture/remote/${remoteId}/receipts`,
      ssh: "fixture.invalid",
    };

    expect(commsSources({ local, remote })).toEqual([local, remote]);
  }
);

const traffic = (
  at: number,
  state: TrafficEvent["state"],
  messageId = "message-a",
  recipientDid = "recipient-a"
): TrafficEvent => ({
  messageId,
  recipientDid,
  recipientSeq: 0,
  senderDid: "did:web:sender.invalid",
  seq: 0,
  state,
  time: iso(at),
});

const window = (
  start: number,
  events: readonly TrafficEvent[],
  live?: ReadonlySet<string>
) =>
  usageWindow({ end: start + day, start }, Stream.fromIterable(events), live);

it.effect.prop(
  "usage windows include the start instant but exclude the end instant",
  [epoch, Schema.Literals(["accepted", "delivered", "acked"])],
  ([start, state]) =>
    Effect.gen(function* halfOpenUsage() {
      const stats = yield* window(start, [
        traffic(start - 1, state),
        traffic(start, state),
        traffic(start + day, state),
      ]);

      const key = state === "accepted" ? "sent" : state;
      expect(stats[key]).toBe(1);
    })
);

it.effect.prop(
  "future delivery does not settle an in-window accepted message",
  [epoch, positive],
  ([start, delta]) =>
    Effect.gen(function* futureDelivery() {
      const recipient = `fixture-${delta}`;

      const stats = yield* window(
        start,
        [
          traffic(start, "accepted", "message-a", recipient),
          traffic(start + day + delta, "delivered", "message-a", recipient),
        ],
        new Set([recipient])
      );

      expect(stats).toMatchObject({
        delivered: 0,
        sent: 1,
        undelivered: 1,
        undeliveredRecipients: [{ count: 1, did: recipient }],
      });
    })
);

it.effect.prop(
  "queued rows alone never become usage or delivery evidence",
  [epoch, integer(1, 20)],
  ([start, n]) =>
    Effect.gen(function* queuedEvents() {
      const stats = yield* window(
        start,
        Array.from({ length: n }, (_, i) =>
          traffic(start + i, "queued", `message-${i}`)
        )
      );

      expect(stats).toMatchObject({
        acked: 0,
        delivered: 0,
        replays: 0,
        sent: 0,
        undelivered: 0,
      });
    })
);

it.effect.prop(
  "an early ack does not create negative latency samples",
  [epoch, positive],
  ([start, delta]) =>
    Effect.gen(function* negativeAck() {
      const stats = yield* window(start, [
        traffic(start + delta, "accepted"),
        traffic(start, "acked"),
      ]);

      expect(stats.acked).toBe(1);
      expect(stats.ackLatency).toEqual({ p50: null, p95: null });
    })
);

it.effect.prop(
  "an early delivery counts but cannot create negative delivery latency",
  [epoch, positive],
  ([start, delta]) =>
    Effect.gen(function* negativeDelivery() {
      const stats = yield* window(start, [
        traffic(start + delta, "accepted"),
        traffic(start, "delivered"),
      ]);

      expect(stats).toMatchObject({
        delivered: 1,
        deliveryLatency: { p50: null, p95: null },
        undelivered: 0,
      });
    })
);

it.effect.prop(
  "delivered recipients are unique and only reflect delivery inside the window",
  [epoch, integer(1, 20)],
  ([start, repeats]) =>
    Effect.gen(function* recipientsWithinBounds() {
      const events = [
        traffic(start - 1, "delivered", "old", "old-recipient"),
        traffic(start + day, "delivered", "future", "future-recipient"),
        traffic(start + 1, "acked", "ack", "ack-only"),
        ...Array.from({ length: repeats }, (_, i) =>
          traffic(start + i, "delivered", `message-${i}`)
        ),
      ];

      expect(
        yield* deliveredRecipients(
          { end: start + day, start },
          Stream.fromIterable(events)
        )
      ).toEqual(new Set(["recipient-a"]));
    })
);

const deliveryBatch = (start: number, total: number, absent: number) =>
  Array.from({ length: total }, (_, i) => {
    const sent = traffic(start, "accepted", `message-${i}`, `fixture-${i}`);

    return i < absent
      ? [sent]
      : [
          sent,
          {
            ...sent,
            state: "delivered" as const,
            time: iso(start + 1),
          },
        ];
  }).flat();

it.effect.prop(
  "readerless exclusions apply at exactly one fifth of destinations",
  [epoch, integer(1, 8)],
  ([start, n]) =>
    Effect.gen(function* readerlessThreshold() {
      const stats = yield* window(start, deliveryBatch(start, 5 * n, n));
      expect(stats).toMatchObject({
        readerless: n,
        readerlessRefused: false,
        sent: 4 * n,
        undelivered: 0,
      });
    })
);

it.effect.prop(
  "readerless filtering refuses above one fifth of destinations without dropping their mail",
  [epoch, integer(1, 8)],
  ([start, n]) =>
    Effect.gen(function* readerlessCap() {
      const stats = yield* window(start, deliveryBatch(start, 5 * n, n + 1));
      expect(stats).toMatchObject({
        readerless: 0,
        readerlessRefused: true,
        sent: 5 * n,
        undelivered: n + 1,
      });
    })
);

it.effect.prop(
  "previous readership protects a missed-delivery destination from readerless exclusion",
  [epoch, integer(1, 8)],
  ([start, n]) =>
    Effect.gen(function* previouslyLive() {
      const stats = yield* window(
        start,
        deliveryBatch(start, 5 * n, n),
        new Set(["fixture-0"])
      );

      expect(stats).toMatchObject({
        readerless: n - 1,
        sent: 4 * n + 1,
        undelivered: 1,
        undeliveredRecipients: [{ count: 1, did: "fixture-0" }],
      });
    })
);

it.effect.prop(
  "zero observed deliveries disables exclusion even when few destinations lack previous readership",
  [epoch, integer(1, 8)],
  ([start, n]) =>
    Effect.gen(function* noDeliveryEvidence() {
      const total = 5 * n;

      const live = new Set(
        Array.from({ length: total - 1 }, (_, i) => `fixture-${i + 1}`)
      );

      const stats = yield* window(
        start,
        deliveryBatch(start, total, total),
        live
      );

      expect(stats).toMatchObject({
        readerless: 0,
        readerlessRefused: true,
        sent: total,
        undelivered: total,
      });
    })
);

it.effect.prop(
  "traffic exports never coerce string or negative sequence numbers",
  [epoch, positive, Schema.Literals(["seq", "recipientSeq"]), Schema.Boolean],
  ([start, id, field, string]) =>
    Effect.gen(function* invalidSequence() {
      const raw = JSON.stringify({
        ...traffic(start, "accepted"),
        [field]: string ? `${id}` : -id,
      });

      const error = yield* Effect.flip(decodeTrafficLine(raw));
      expect(error).toEqual(
        new FleetError({ reason: "Invalid traffic metadata" })
      );
    })
);
