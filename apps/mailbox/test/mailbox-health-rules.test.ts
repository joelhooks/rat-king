import { it } from "@effect/vitest";
import * as Status from "@rat-king/lexicon/attention.status";
import * as Health from "@rat-king/lexicon/mailbox.nameHealth";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { delegates } from "../src/attention-directory.ts";
import { nameHealth } from "../src/name-health.ts";
import type { Sql } from "../src/sqlite.ts";
import { tid } from "../src/tid.ts";
import { testStoreFor } from "./helpers.ts";
import {
  did,
  epoch,
  integer,
  iso,
  receipt,
  serial,
} from "./mailbox-rule-inputs.ts";

const reader = "did:web:reader.example.invalid";

const recipient = "did:web:mailbox.example.invalid";

const sender = "did:web:sender.example.invalid";

const params = Schema.decodeUnknownSync(Health.Params)({
  name: "mailbox",
  recipientDid: recipient,
});

const health = (sql: Sql) => nameHealth(sql, params, reader, [reader]);

const storage = testStoreFor(recipient);

interface Row {
  readonly at: number;
  readonly id: number;
  readonly state:
    | "accepted"
    | "queued"
    | "delivered"
    | "acked"
    | "failed"
    | "expired";
  readonly woke?: boolean;
  readonly admission?: number;
  readonly admissionSeq?: number | null;
}

const add = (sql: Sql, row: Row) => {
  const messageId = tid(row.at, row.id);

  const encoded = {
    message: { messageId, senderDid: sender },
    recipientDid: recipient,
    recordedAt: iso(row.at),
    seq: row.id,
    state: row.state,
  };

  const current = receipt(
    row.woke === undefined ? encoded : { ...encoded, woke: row.woke }
  );

  const admission = {
    ...current,
    recordedAt: iso(row.admission ?? row.at),
    seq: row.admissionSeq === undefined ? row.id : row.admissionSeq,
    state: "accepted",
  };

  sql.exec(
    "INSERT INTO messages (sender,tid,value) VALUES (?,?,?)",
    sender,
    messageId,
    JSON.stringify({ admission, current })
  );

  return messageId;
};

it.effect.prop(
  "legacy and unreadable admissions retain the wake view without inventing a waiting time",
  [epoch, Schema.Literals(["accepted", "queued"])],
  ([at, state]) =>
    Effect.gen(function* legacy() {
      const { sql } = yield* storage;
      const first = add(sql, { at, id: 1, state, woke: true });

      const last = add(sql, {
        at: at + 1,
        id: 2,
        state: "queued",
        woke: false,
      });

      const before = yield* health(sql);
      const { newestWaitingAt, waitingSince, ...normal } = before;
      expect(waitingSince).toBe(iso(at));
      expect(newestWaitingAt).toBe(iso(at + 1));

      for (const damaged of [null, "!not a date", "9999-12-31T23:59:60Z"]) {
        sql.exec(
          "UPDATE messages SET value=json_set(value,'$.admission.recordedAt',json(?)) WHERE tid=?",
          JSON.stringify(damaged),
          last
        );
        expect(yield* health(sql)).toEqual(normal);
      }

      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.recordedAt',?) WHERE tid=?",
        iso(at + 1),
        last
      );
      const withoutTime = { ...normal, oldestUndeliveredAt: iso(at + 1) };
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.recordedAt','2026-12-31T23:59:60Z') WHERE tid=?",
        first
      );
      expect(yield* health(sql)).not.toHaveProperty("waitingSince");
      sql.exec(
        "UPDATE messages SET value=json_remove(value,'$.admission.recordedAt') WHERE tid=?",
        first
      );
      expect(yield* health(sql)).toEqual(withoutTime);
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.recordedAt','!not a date') WHERE tid=?",
        first
      );
      expect(yield* health(sql)).toEqual(withoutTime);
      sql.exec(
        "UPDATE messages SET value=json_remove(json_set(value,'$.admission.recordedAt',?),'$.admission.seq') WHERE tid=?",
        iso(at),
        first
      );
      const withoutNumber = yield* health(sql);
      expect(withoutNumber).not.toHaveProperty("waitingSince");
      expect(withoutNumber.oldestWakeSinceAck).not.toHaveProperty("seq");
      expect(withoutNumber.undelivered).toBe(2);
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.seq','1') WHERE tid=?",
        first
      );
      expect(yield* health(sql)).toEqual(withoutNumber);
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.seq',json('true')) WHERE tid=?",
        first
      );
      expect(yield* health(sql)).toEqual(withoutNumber);
      sql.exec(
        "UPDATE messages SET value=json_remove(json_set(value,'$.admission.seq',1),'$.admission.recordedAt','$.current.recordedAt') WHERE tid=?",
        first
      );
      const unstamped = yield* health(sql);
      expect(unstamped).toEqual({
        complete: false,
        oldestUndeliveredAt: iso(at + 1),
        quietUnacked: 1,
        retired: false,
        undelivered: 2,
      });
      sql.exec(
        "INSERT INTO metadata(key,value) VALUES('waitingListing',?)",
        JSON.stringify({ exceptions: [], listedAt: at, throughSeq: 1 })
      );
      expect((yield* health(sql)).waitingSince).toBe(iso(at + 1));
      sql.exec(
        "UPDATE metadata SET value=? WHERE key='waitingListing'",
        JSON.stringify({ exceptions: [1], listedAt: at, throughSeq: 2 })
      );
      expect((yield* health(sql)).waitingSince).toBeNull();
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 5 } }
);

it.effect.prop(
  "Damage confined to the waiting calculation leaves the old health fields intact",
  [epoch, Schema.Literals(["accepted", "queued"])],
  ([at, state]) =>
    Effect.gen(function* damaged() {
      const { sql } = yield* storage;

      const {
        newestWaitingAt: _emptyLast,
        waitingSince: empty,
        ...before
      } = yield* health(sql);

      expect(empty).toBeNull();
      sql.exec(
        "INSERT INTO metadata(key,value) VALUES('waitingListing','broken')"
      );
      expect(yield* health(sql)).toEqual(before);
      sql.exec("DELETE FROM metadata WHERE key='waitingListing'");
      const done = add(sql, { at, id: 1, state: "acked", woke: false });
      const open = add(sql, { at: at + 1, id: 2, state, woke: false });

      const {
        newestWaitingAt: _last,
        waitingSince,
        ...prior
      } = yield* health(sql);

      expect(waitingSince).toBe(iso(at + 1));
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.seq',json('true')) WHERE tid=?",
        done
      );
      expect(yield* health(sql)).toEqual(prior);
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.seq','1') WHERE tid=?",
        done
      );
      expect(yield* health(sql)).toEqual(prior);
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.seq',1) WHERE tid=?",
        done
      );
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.envelope.aad.expiresAt',123) WHERE tid=?",
        open
      );
      expect(yield* health(sql)).toEqual(prior);
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.envelope.aad.expiresAt',9007199254740992) WHERE tid=?",
        open
      );
      expect(yield* health(sql)).toEqual(prior);
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.envelope.aad.expiresAt','1') WHERE tid=?",
        open
      );
      expect(yield* health(sql)).toEqual(prior);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "latest custody and first waiting use admission order while the raw minimum uses time",
  [epoch, Schema.Literals(["delivered", "acked"])],
  ([at, state]) =>
    Effect.gen(function* ordering() {
      const { sql } = yield* storage;
      add(sql, { admissionSeq: 1, at, id: 12, state, woke: false });
      add(sql, {
        admissionSeq: 2,
        at: at + 1,
        id: 2,
        state: "accepted",
        woke: false,
      });
      add(sql, { admissionSeq: 3, at: at + 2, id: 10, state, woke: false });
      add(sql, {
        admissionSeq: 4,
        at: at + 3,
        id: 8,
        state: "queued",
        woke: false,
      });
      add(sql, {
        admissionSeq: 5,
        at: at - 1,
        id: 5,
        state: "accepted",
        woke: false,
      });
      const view = yield* health(sql);
      expect(view.waitingSince).toBe(iso(at + 3));
      expect(view.oldestUndeliveredAt).toBe(iso(at - 1));
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.recordedAt',?) WHERE tid=?",
        iso(at - 2),
        tid(at + 1, 2)
      );
      const earlier = yield* health(sql);
      expect(earlier.oldestUndeliveredAt).toBe(iso(at - 2));
      expect(earlier.waitingSince).toBe(iso(at + 3));

      const {
        newestWaitingAt: _last,
        waitingSince: _waiting,
        ...legacy
      } = earlier;

      const early = tid(at + 1, 2);
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.seq',3) WHERE tid=?",
        early
      );
      expect(yield* health(sql)).toEqual(legacy);
      sql.exec(
        "UPDATE messages SET value=json_set(value,'$.admission.seq',2,'$.envelope.aad.expiresAt','2026-12-31T23:59:60Z') WHERE tid=?",
        early
      );
      expect(yield* health(sql)).toEqual(legacy);
    }).pipe(Effect.scoped)
);

const Scenario = Schema.Struct({
  expired: Schema.Boolean,
  listed: Schema.Boolean,
  state: Schema.Literals([
    "accepted",
    "queued",
    "delivered",
    "acked",
    "expired",
    "failed",
  ]),
});

const open = (r: typeof Scenario.Type) =>
  (r.state === "accepted" || r.state === "queued") && !r.expired;

it.effect.prop(
  "waiting starts in admission order beyond current custody and individual live listings, including after a failed or expired delivery",
  [
    Schema.Array(Scenario).check(Schema.isMinLength(2), Schema.isMaxLength(18)),
    epoch,
  ],
  ([rows, at]) =>
    Effect.gen(function* boundary() {
      const { sql } = yield* storage;
      const exceptions: number[] = [];

      for (const [i, row] of rows.entries()) {
        const seq = 10 * (i + 1);

        const messageId = add(sql, {
          admission: at - i,
          admissionSeq: seq,
          at: at + i,
          id: i + 1,
          state: row.state,
          woke: true,
        });

        if (!row.listed) {
          exceptions.push(seq);
        }

        if (row.expired) {
          sql.exec(
            "UPDATE messages SET value=json_set(value,'$.envelope.aad.expiresAt',?) WHERE tid=?",
            iso(0),
            messageId
          );
        }
      }

      sql.exec(
        "INSERT INTO metadata(key,value) VALUES('waitingListing',?)",
        JSON.stringify({
          exceptions,
          listedAt: -1,
          throughSeq: 10 * rows.length,
        })
      );

      const end = rows.findLastIndex(
        (r) =>
          r.state === "delivered" ||
          r.state === "acked" ||
          (open(r) && r.listed)
      );

      const first = rows.findIndex((r, i) => i > end && open(r));
      const view = yield* health(sql);
      const last = rows.findLastIndex((r, i) => i > end && open(r));
      expect(view.waitingSince).toBe(first === -1 ? null : iso(at - first));
      expect(view.newestWaitingAt).toBe(last === -1 ? null : iso(at - last));
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 100 } }
);

it.effect.prop(
  "a wake at the exact last ack is not counted as newer",
  [epoch, integer(1, 200)],
  ([at, n]) =>
    Effect.gen(function* sameInstant() {
      const { sql } = yield* storage;
      add(sql, { at, id: n, state: "acked" });
      const first = add(sql, { at, id: n + 1, state: "accepted", woke: true });

      const second = add(sql, {
        at: at + 1,
        id: n + 2,
        state: "delivered",
        woke: true,
      });

      const view = yield* health(sql);
      expect(view.oldestWake?.id).toBe(first);
      expect(view.oldestWakeSinceAck?.id).toBe(second);
      expect(view.wakesSinceAck).toBe(1);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "oldest wake follows recorded time rather than state or admission scan order",
  [epoch, integer(1, 200)],
  ([at, n]) =>
    Effect.gen(function* earlierDelivered() {
      const { sql } = yield* storage;
      add(sql, { at: at + n, id: 1, state: "accepted", woke: true });
      const first = add(sql, { at, id: 2, state: "delivered", woke: true });
      const view = yield* health(sql);
      expect(view.oldestWake?.id).toBe(first);
      expect(view.oldestWakeSinceAck?.id).toBe(first);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "wake cursor uses admission sequence, not the later delivery receipt sequence",
  [epoch, integer(2, 500)],
  ([at, n]) =>
    Effect.gen(function* wakeCursor() {
      const { sql } = yield* storage;

      const message = add(sql, {
        admissionSeq: 1,
        at,
        id: n,
        state: "delivered",
        woke: true,
      });

      const view = yield* health(sql);
      expect(view.oldestWakeSinceAck).toMatchObject({ id: message, seq: 1 });
      expect(view.oldestWake).not.toHaveProperty("seq");
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "the legacy wake shape omits a missing sequence instead of inventing one",
  [epoch, integer(1, 500)],
  ([at, n]) =>
    Effect.gen(function* noSyntheticCursor() {
      const { sql } = yield* storage;
      add(sql, {
        admissionSeq: null,
        at,
        id: n,
        state: "delivered",
        woke: true,
      });
      const view = yield* health(sql);
      expect(view.oldestWakeSinceAck).toBeDefined();
      expect(view.oldestWakeSinceAck).not.toHaveProperty("seq");
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "the backlog age comes from admission, not a later queue receipt",
  [epoch, serial],
  ([at, gap]) =>
    Effect.gen(function* backlogAge() {
      const { sql } = yield* storage;
      add(sql, {
        admission: at,
        at: at + gap,
        id: 1,
        state: "queued",
        woke: true,
      });
      const view = yield* health(sql);
      expect(view.oldestUndeliveredAt).toBe(iso(at));
      expect(view.oldestWake?.recordedAt).toBe(iso(at + gap));
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a legacy lease falls back to the stored lease ID and omits pane attribution",
  [epoch, serial],
  ([expiresAt, generation]) =>
    Effect.gen(function* oldLease() {
      const { sql } = yield* storage;
      const leaseId = `fixture-${generation}`;
      sql.exec(
        "INSERT INTO lease (singleton,value) VALUES (1,?)",
        JSON.stringify({ expiresAt, generation, leaseId })
      );
      const view = yield* health(sql);
      expect(view.lease).toEqual({
        expiresAt: iso(expiresAt),
        generation,
        holder: leaseId,
      });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a retired name projects retirement even with no queued mail",
  [epoch, serial],
  ([at, n]) =>
    Effect.gen(function* retiredHealth() {
      const { sql } = yield* storage;
      sql.exec(
        "INSERT INTO metadata (key,value) VALUES ('retirement',?)",
        JSON.stringify({ by: did(n), name: `mailbox-${n}`, retiredAt: at })
      );
      expect(yield* health(sql)).toEqual({
        complete: true,
        newestWaitingAt: null,
        quietUnacked: 0,
        retired: true,
        undelivered: 0,
        waitingSince: null,
      });
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "malformed stored health rows fail as unavailable, not as a healthy empty read",
  [serial],
  ([n]) =>
    Effect.gen(function* badLease() {
      const { sql } = yield* storage;
      sql.exec(
        "INSERT INTO lease (singleton,value) VALUES (1,?)",
        JSON.stringify({ generation: -n })
      );
      const result = yield* health(sql).pipe(Effect.result);
      expect(result).toMatchObject({
        failure: { error: "MailboxUnavailable", status: 503 },
      });
    }).pipe(Effect.scoped)
);

const decodeStatus = Schema.decodeUnknownSync(Status.Main);

const status = (state: "busy" | "dnd" | "available", until?: number) => {
  const value = {
    $type: "sh.mschf.ratking.attention.status",
    state,
    version: "0.1",
  };

  return decodeStatus(
    until === undefined ? value : { ...value, until: iso(until) }
  );
};

const busy = Schema.Literals(["busy", "dnd"]);

it.prop(
  "a busy or do-not-disturb delegation stops at its exact expiry",
  [epoch, busy],
  ([until, state]) => {
    const setting = status(state, until);
    expect(delegates(setting, until - 1)).toBe(true);
    expect(delegates(setting, until)).toBe(false);
  }
);

it.prop(
  "being available never enables delegation even with a future deadline",
  [epoch, serial],
  ([now, gap]) => {
    expect(delegates(status("available", now + gap), now)).toBe(false);
  }
);

it.prop(
  "an undated busy or do-not-disturb setting does not acquire an implicit expiry",
  [epoch, serial, busy],
  ([now, gap, state]) => {
    const setting = status(state);
    expect(delegates(setting, now)).toBe(true);
    expect(delegates(setting, now + gap)).toBe(true);
  }
);
