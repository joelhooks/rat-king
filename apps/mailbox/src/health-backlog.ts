import * as Defs from "@rat-king/lexicon/defs";
import { Option, Schema } from "effect";

import { listingTest, pastDue } from "./listed.ts";
import type { Sql } from "./sqlite.ts";
import { Listing } from "./store.ts";

const WakeRow = Schema.Struct({
  seq: Schema.NullOr(Defs.Receipt.schema.fields.seq),
  value: Schema.String,
});

type Row = typeof WakeRow.Type;

const decodeWake = Schema.decodeUnknownSync(WakeRow);

const decodeReceipt = Schema.decodeSync(Schema.fromJsonString(Defs.Receipt));

const openRow = Schema.decodeUnknownSync(
  Schema.Struct({
    ...WakeRow.fields,
    accepted: Schema.Literals([0, 1]),
    at: Schema.Unknown,
    expiry: Schema.Unknown,
    kind: Schema.NullOr(Schema.String),
    seq: Schema.Unknown,
  })
);

const wake = ({ seq, value }: Row) => ({ receipt: decodeReceipt(value), seq });

const CAP = 10_001;

const openLetters = `SELECT accepted,kind,CASE WHEN seq BETWEEN 1 AND 9007199254740991 THEN seq END AS seq,at,expiry,value FROM (
 SELECT 1 AS accepted,json_type(value,'$.admission.seq') AS kind,json_extract(value,'$.admission.seq') AS seq,json_extract(value,'$.admission.recordedAt') AS at,value -> '$.envelope.aad.expiresAt' AS expiry,json_extract(value,'$.current') AS value
 FROM messages WHERE json_extract(value,'$.current.state')='accepted'
 UNION ALL
 SELECT 0 AS accepted,json_type(value,'$.admission.seq') AS kind,json_extract(value,'$.admission.seq') AS seq,json_extract(value,'$.admission.recordedAt') AS at,value -> '$.envelope.aad.expiresAt' AS expiry,json_extract(value,'$.current') AS value
 FROM messages WHERE json_extract(value,'$.current.state')='queued' ORDER BY seq)`;

const pending = (
  sql: Sql,
  accepted: readonly Row[],
  queued: readonly Row[]
) => {
  const rows = accepted.map(wake);

  if (rows.length < CAP) {
    const rest = sql.exec(
      "SELECT json_extract(value,'$.current') AS value, json_extract(value,'$.admission.seq') AS seq FROM messages WHERE json_extract(value,'$.current.state')='delivered' ORDER BY json_extract(value,'$.admission.seq') ASC LIMIT ?",
      CAP - rows.length
    );

    for (const row of rest) {
      rows.push(wake(decodeWake(row)));
    }
  }

  return [...rows, ...queued.slice(0, CAP - rows.length).map(wake)];
};

const checkListing = (sql: Sql) => {
  const [row] = sql.exec(
    "SELECT value FROM metadata WHERE key='waitingListing'"
  );

  return listingTest(
    row === undefined
      ? undefined
      : Schema.decodeUnknownSync(
          Schema.Struct({ value: Schema.fromJsonString(Listing) })
        )(row).value
  );
};

const endpoint = Schema.decodeUnknownSync(
  Schema.Struct({
    kind: Schema.Literals(["integer", "real"]),
    seq: Defs.Receipt.schema.fields.seq,
  })
);

const latest = (sql: Sql, state: "delivered" | "acked") => {
  const [row] = sql.exec(
    "SELECT json_type(value,'$.admission.seq') AS kind,json_extract(value,'$.admission.seq') AS seq FROM messages WHERE json_extract(value,'$.current.state')=? ORDER BY json_extract(value,'$.admission.seq') DESC LIMIT 1",
    state
  );

  return row === undefined ? 0 : endpoint(row).seq;
};

const validSeq = Schema.is(Defs.Receipt.schema.fields.seq);

const validTime = Schema.is(Defs.Receipt.schema.fields.recordedAt);

const admissionNumber = (row: ReturnType<typeof openRow>) =>
  (row.kind === "integer" || row.kind === "real") && validSeq(row.seq)
    ? row.seq
    : null;

const expiryTime = Schema.decodeUnknownSync(
  Schema.NullOr(
    Schema.fromJsonString(
      Schema.String.check(
        Schema.makeFilter(
          (value) => validTime(value) && Number.isFinite(Date.parse(value))
        )
      )
    )
  )
);

const waitingReader = Option.liftThrowable((sql: Sql, now: number) => {
  const high = Math.max(latest(sql, "delivered"), latest(sql, "acked"));
  const listed = checkListing(sql);
  let first: string | null | undefined = null;
  let last: string | null | undefined = null;

  return {
    observe: Option.liftThrowable(
      (
        row: ReturnType<typeof openRow>,
        seq: number | null,
        at: string | null
      ) => {
        const expiry = expiryTime(row.expiry) ?? undefined;

        if (seq === null || seq === high) {
          return false;
        }

        if (seq > high && !pastDue(expiry, now)) {
          if (listed(seq, expiry)) {
            first = null;
            last = null;
          } else {
            last = at ?? undefined;

            if (first === null) {
              first = last;
            }
          }
        }

        return true;
      }
    ),
    result: () =>
      first === undefined ||
      last === undefined ||
      (first !== null && !Number.isFinite(Date.parse(first))) ||
      (last !== null && !Number.isFinite(Date.parse(last)))
        ? undefined
        : { newestWaitingAt: last, waitingSince: first },
  };
});

export const healthBacklog = (sql: Sql, now: number) => {
  let waiting = waitingReader(sql, now);
  const accepted: Row[] = [];
  const queued: Row[] = [];
  let count = 0;
  let oldest: string | null = null;

  for (const raw of sql.exec(openLetters)) {
    const row = openRow(raw);
    const seq = admissionNumber(row);

    const at = validTime(row.at) ? row.at : null;

    const target = row.accepted === 1 ? accepted : queued;

    if (target.length < CAP) {
      target.push({ seq, value: row.value });
    }

    count += 1;

    if (at !== null && (oldest === null || at < oldest)) {
      oldest = at;
    }

    if (
      Option.isSome(waiting) &&
      !Option.contains(waiting.value.observe(row, seq, at), true)
    ) {
      waiting = Option.none();
    }
  }

  return {
    count,
    oldest,
    unacked: pending(sql, accepted, queued),
    waiting: Option.getOrUndefined(waiting)?.result(),
  };
};
