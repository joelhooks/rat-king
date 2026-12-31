import { plaintextBody } from "@rat-king/envelope/signed";
import * as Defs from "@rat-king/lexicon/defs";
import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import { DateTime, Effect, Option, Schema } from "effect";

import { failure } from "./failure.ts";
import type { Sql } from "./sqlite.ts";
import type { Event, Transaction } from "./store.ts";
import { recordTurnStart, turnStartTable } from "./turn-starts.ts";

export const trafficDid = "did:web:rat-king-traffic.internal.invalid";

export const TrafficEntry = Schema.Struct(Traffic.Entry.schema.fields);

export const TrafficOutboxEntry = Schema.Struct({
  ...Traffic.Entry.schema.fields,
  critical: Schema.optionalKey(Schema.Boolean),
});

export type TrafficEntryValue = typeof TrafficOutboxEntry.Type;

const Row = Schema.Struct({ value: Schema.String });

const Sequence = Schema.Struct({ seq: Schema.Int });

export const trafficTables = (sql: Sql) => {
  turnStartTable(sql);
  sql.exec(
    "CREATE TABLE IF NOT EXISTS traffic_outbox (seq INTEGER PRIMARY KEY, value TEXT NOT NULL)"
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS traffic (seq INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, recipient_seq INTEGER NOT NULL, value TEXT NOT NULL, UNIQUE(recipient,recipient_seq))"
  );
};

export const projectTraffic = (
  tx: Transaction,
  event: Event,
  delegation = false
) => {
  if (
    !Schema.is(Defs.MessageEvent)(event) &&
    !Schema.is(Defs.ReceiptEvent)(event)
  ) {
    throw failure("MailboxUnavailable", 503, "Unknown mailbox event");
  }

  const { receipt } = event;
  const message = tx.get(receipt.message.senderDid, receipt.message.messageId);

  if (!message) {
    throw failure("MailboxUnavailable", 503, "Missing traffic message");
  }

  const body = Effect.runSync(Effect.option(plaintextBody(message.envelope)));

  const critical =
    delegation &&
    message.critical === true &&
    Schema.is(Defs.MessageEvent)(event);

  const metadata = {};

  if (critical) {
    Object.assign(metadata, { critical: true });
  }

  if (receipt.resolvedFrom !== undefined) {
    Object.assign(metadata, { resolvedFrom: receipt.resolvedFrom });
  }

  return Schema.decodeUnknownSync(TrafficOutboxEntry)({
    ...metadata,
    ...Option.match(body, {
      onNone: () => ({}),
      onSome: (text) => ({ body: text }),
    }),
    ciphertextSize: message.envelope.ciphertext.length,
    messageId: receipt.message.messageId,
    recipientDid: receipt.recipientDid,
    recipientSeq: event.seq,
    senderDid: receipt.message.senderDid,
    seq: event.seq,
    state: receipt.state,
    time: DateTime.formatIso(DateTime.nowUnsafe()),
  });
};

export const pendingTraffic = (sql: Sql) =>
  Array.from(
    sql.exec("SELECT value FROM traffic_outbox ORDER BY seq LIMIT 100"),
    (row) =>
      Schema.decodeUnknownSync(Schema.fromJsonString(TrafficOutboxEntry))(
        Schema.decodeUnknownSync(Row)(row).value
      )
  );

const countCritical = (sql: Sql, entry: TrafficEntryValue) => {
  if (entry.critical !== true || entry.state !== "accepted") {
    return;
  }

  const inserted = [
    ...sql.exec(
      "INSERT OR IGNORE INTO metadata (key,value) VALUES (?,?) RETURNING key",
      `critical-seen:${entry.senderDid}:${entry.messageId}`,
      "1"
    ),
  ];

  if (inserted.length === 0) {
    return;
  }

  const day = entry.time.slice(0, 10);
  sql.exec(
    "INSERT INTO metadata (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=json_set(value,'$.count',json_extract(value,'$.count')+1)",
    `critical-count:${day}:${entry.senderDid}`,
    JSON.stringify({ count: 1, day, senderDid: entry.senderDid })
  );
};

export const appendTraffic = (
  sql: Sql,
  entries: readonly TrafficEntryValue[]
) => {
  sql.transaction(() => {
    for (const entry of entries) {
      const { critical: _critical, ...publicEntry } = entry;
      sql.exec(
        "INSERT OR IGNORE INTO traffic (recipient,recipient_seq,value) VALUES (?,?,?)",
        entry.recipientDid,
        entry.recipientSeq,
        JSON.stringify(publicEntry)
      );
      countCritical(sql, entry);
      recordTurnStart(sql, entry);
    }
  });
};

export const trafficWatermark = (sql: Sql) => {
  const [row] = [
    ...sql.exec("SELECT COALESCE(MAX(seq),0) AS seq FROM traffic"),
  ];

  return Schema.decodeUnknownSync(Sequence)(row).seq;
};

const position = (cursor: string) => {
  if (
    !/^(?:0|[1-9][0-9]*)$/u.test(cursor) ||
    !Number.isSafeInteger(Number(cursor))
  ) {
    throw failure("InvalidCursor");
  }

  return Number(cursor);
};

export const listTraffic = (
  sql: Sql,
  params: Traffic.ParamsValue,
  delegation = false,
  now = DateTime.nowUnsafe()
): Traffic.OutputValue => {
  const cursor = position(params.cursor ?? "0");

  if (cursor > trafficWatermark(sql)) {
    throw failure("InvalidCursor");
  }

  const events = Array.from(
    sql.exec(
      "SELECT seq,value FROM traffic WHERE seq > ? ORDER BY seq LIMIT ?",
      cursor,
      params.limit ?? 50
    ),
    (row) => {
      const { value } = Schema.decodeUnknownSync(Row)(row);
      const { seq } = Schema.decodeUnknownSync(Sequence)(row);

      return {
        ...Schema.decodeUnknownSync(Schema.fromJsonString(TrafficEntry))(value),
        seq,
      };
    }
  );

  const result: Traffic.OutputValue = {
    cursor: String(events.at(-1)?.seq ?? cursor),
    events,
  };

  if (delegation) {
    const day = DateTime.formatIso(now).slice(0, 10);

    const criticalCounts = [
      ...new Set(events.map((entry) => entry.senderDid)),
    ].flatMap((sender) => {
      const [row] = [
        ...sql.exec(
          "SELECT value FROM metadata WHERE key=?",
          `critical-count:${day}:${sender}`
        ),
      ];

      return row === undefined
        ? []
        : [
            Schema.decodeUnknownSync(
              Schema.fromJsonString(Traffic.CriticalCount)
            )(Schema.decodeUnknownSync(Row)(row).value),
          ];
    });

    Object.assign(result, { criticalCounts });
  }

  return result;
};

const currentWindow = (sql: Sql): Traffic.WindowValue => {
  const [first] = [
    ...sql.exec(
      "SELECT seq,json_extract(value,'$.time') AS start FROM traffic ORDER BY seq LIMIT 1"
    ),
  ];

  const bounds = {
    discardedThrough: 0,
    generation: "legacy",
    high: trafficWatermark(sql),
  };

  if (first === undefined) {
    return bounds;
  }

  const { seq, start } = Schema.decodeUnknownSync(
    Schema.Struct({
      seq: TrafficEntry.fields.seq,
      start: TrafficEntry.fields.time,
    })
  )(first);

  return { ...bounds, oldest: seq, start };
};

export const trafficGap = (
  params: Traffic.ParamsValue,
  window: Traffic.WindowValue
): Traffic.GapValue | undefined => {
  const cursor =
    params.cursor === undefined ? undefined : position(params.cursor);

  if (
    params.generation !== undefined &&
    params.generation !== window.generation
  ) {
    return { error: "TrafficGap", reason: "generation", window };
  }

  if (cursor !== undefined && cursor < window.discardedThrough) {
    return { error: "TrafficGap", reason: "expired", window };
  }

  return undefined;
};

export const trafficPage = (
  sql: Sql,
  params: Traffic.ParamsValue,
  delegation: boolean
) => {
  if (params.window !== true && params.generation === undefined) {
    return {
      body: JSON.stringify(listTraffic(sql, params, delegation)),
      status: 200,
    };
  }

  return sql.transaction(() => {
    const window = currentWindow(sql);
    const gap = trafficGap(params, window);

    if (gap !== undefined) {
      return { body: JSON.stringify(gap), status: 410 };
    }

    const page = listTraffic(sql, params, delegation);

    return { body: JSON.stringify({ ...page, window }), status: 200 };
  });
};

export const trafficPermission = (
  issuer: string,
  operators: readonly string[],
  observers: readonly string[]
) => {
  if (!operators.includes(issuer) && !observers.includes(issuer)) {
    throw failure("Forbidden", 403);
  }
};
