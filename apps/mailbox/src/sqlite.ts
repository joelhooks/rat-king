import * as Prefs from "@rat-king/lexicon/attention.prefs";
import * as AttentionReceipt from "@rat-king/lexicon/attention.receipt";
import * as Status from "@rat-king/lexicon/attention.status";
import * as Defs from "@rat-king/lexicon/defs";
import * as List from "@rat-king/lexicon/mailbox.list";
import { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Effect, Layer, Schema } from "effect";

import { base64url, unbase64url } from "./auth.ts";
import { cellNameTables, writeNameState } from "./cell-name-state.ts";
import { eventPositions } from "./event-position.ts";
import { failure } from "./failure.ts";
import type { NameStateValue } from "./name-state.ts";
import {
  Lease,
  Listing,
  MailboxStore,
  OpenLetter,
  Retirement,
  storageOperation,
} from "./store.ts";
import type {
  Event,
  LeaseValue,
  Message,
  ReadTransaction,
  Transaction,
} from "./store.ts";
import { projectTraffic, trafficTables } from "./traffic-store.ts";

export interface Sql {
  readonly exec: (
    query: string,
    ...bindings: readonly (string | number)[]
  ) => Iterable<unknown>;
  readonly transaction: <A>(operation: () => A) => A;
}

const SHARED_ID_ROWS = 100;

const Row = Schema.Struct({ value: Schema.String });

const BacklogRow = Schema.Struct({
  count: Schema.Int,
  oldestAt: Schema.NullOr(Schema.String),
});

const NumberRow = Schema.Struct({
  value: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)
  ),
});

const Persisted = Schema.Struct({
  admission: Defs.Receipt,
  canonicalBytes: Schema.String,
  critical: Schema.optionalKey(Schema.Boolean),
  current: Defs.Receipt,
  delegationPending: Schema.optionalKey(
    Schema.Struct({
      copyId: Schema.String,
      delegateDid: Schema.String,
      delegateName: Schema.String,
      desk: Schema.String,
    })
  ),
  envelope: Defs.EncryptedEnvelope,
});

const MessageRow = Schema.Struct({ value: Schema.fromJsonString(Persisted) });

const readMessages = (
  sql: Sql,
  query: string,
  through: number,
  limit: number
) =>
  Array.from(
    sql.exec(query, through, limit),
    (row) => Schema.decodeUnknownSync(MessageRow)(row).value
  );

const EventSchema = List.Output;

const firstValue = (
  sql: Sql,
  query: string,
  ...bindings: readonly (string | number)[]
) => {
  const [row] = [...sql.exec(query, ...bindings)];

  return row === undefined
    ? undefined
    : Schema.decodeUnknownSync(Row)(row).value;
};

export interface MailboxStorage {
  readonly transaction: <A>(
    operation: () => A,
    shouldArm: () => boolean
  ) => Promise<A>;
}

export const sqliteStore = (
  sql: Sql,
  recipient: string,
  committed?: (events: readonly Event[], lease: LeaseValue | undefined) => void,
  delegation = false,
  storage?: MailboxStorage
) => {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS messages (sender TEXT NOT NULL, tid TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(sender, tid))"
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS messages_custody ON messages(json_extract(value,'$.current.state'),json_extract(value,'$.admission.seq'))"
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS messages_admission ON messages(json_extract(value,'$.admission.seq'))"
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY CHECK(seq > 0 AND seq <= 9007199254740991), value TEXT NOT NULL)"
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS lease (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), value TEXT NOT NULL)"
  );
  sql.exec(
    "INSERT OR IGNORE INTO metadata (key,value) VALUES ('recipient',?)",
    recipient
  );
  sql.exec(
    "INSERT OR IGNORE INTO metadata (key,value) VALUES ('cursorSecret',?)",
    base64url(crypto.getRandomValues(new Uint8Array(32)))
  );

  sql.exec("CREATE INDEX IF NOT EXISTS messages_tid ON messages(tid)");
  sql.exec(
    "CREATE INDEX IF NOT EXISTS messages_delegation_pending ON messages(json_extract(value,'$.admission.seq')) WHERE json_extract(value,'$.delegationPending') IS NOT NULL"
  );

  for (const action of ["INSERT", "UPDATE"]) {
    sql.exec(`CREATE TRIGGER IF NOT EXISTS messages_ack_${action} AFTER ${action} ON messages
      WHEN json_extract(NEW.value,'$.current.state')='acked'
        AND json_type(NEW.value,'$.current.recordedAt')='text'
      BEGIN
        INSERT INTO metadata(key,value) VALUES ('lastAckAt',json_extract(NEW.value,'$.current.recordedAt'))
        ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE excluded.value > metadata.value;
      END`);
  }

  if (
    firstValue(sql, "SELECT value FROM metadata WHERE key='lastAckAt'") ===
    undefined
  ) {
    sql.exec(
      "INSERT OR IGNORE INTO metadata(key,value) SELECT 'lastAckAt',COALESCE(MAX(json_extract(value,'$.current.recordedAt')),'') FROM messages WHERE json_extract(value,'$.current.state')='acked' AND json_type(value,'$.current.recordedAt')='text'"
    );
  }

  trafficTables(sql);
  cellNameTables(sql);

  const secret = unbase64url(
    firstValue(sql, "SELECT value FROM metadata WHERE key='cursorSecret'") ?? ""
  );

  const reader: ReadTransaction = {
    admissionsById: (id) =>
      Array.from(
        sql.exec(
          "SELECT value FROM messages WHERE (sender,tid) IN (SELECT sender,tid FROM messages WHERE tid = ?) ORDER BY json_extract(value,'$.admission.seq') ASC LIMIT ?",
          id,
          SHARED_ID_ROWS
        ),
        (row) => Schema.decodeUnknownSync(MessageRow)(row).value
      ),
    admissionsThrough: (through, limit) =>
      readMessages(
        sql,
        "SELECT value FROM messages WHERE json_extract(value,'$.admission.seq') <= ? ORDER BY json_extract(value,'$.admission.seq') DESC LIMIT ?",
        through,
        limit
      ),
    attentionPreferences: () => {
      const value = firstValue(
        sql,
        "SELECT value FROM metadata WHERE key='attentionPreferences'"
      );

      return value === undefined
        ? undefined
        : Schema.decodeUnknownSync(Schema.fromJsonString(Prefs.Main))(value);
    },
    attentionStatus: () => {
      const value = firstValue(
        sql,
        "SELECT value FROM metadata WHERE key='attentionStatus'"
      );

      return value === undefined
        ? undefined
        : Schema.decodeUnknownSync(Schema.fromJsonString(Status.Main))(value);
    },
    delivered: () =>
      Array.from(
        sql.exec(
          "SELECT value FROM messages WHERE json_extract(value,'$.current.state')='delivered' ORDER BY json_extract(value,'$.admission.seq') ASC"
        ),
        (row) =>
          Schema.decodeUnknownSync(Persisted)(
            JSON.parse(Schema.decodeUnknownSync(Row)(row).value)
          )
      ),
    document: () => {
      const value = firstValue(
        sql,
        "SELECT value FROM metadata WHERE key='didDocument'"
      );

      return value === undefined
        ? undefined
        : Schema.decodeUnknownSync(Defs.DidDocument)(JSON.parse(value));
    },
    events: (after, through, limit) =>
      Array.from(
        sql.exec(
          "SELECT value FROM events WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?",
          after,
          through,
          limit
        ),
        (row) => {
          const [event] = Schema.decodeUnknownSync(EventSchema)({
            events: [JSON.parse(Schema.decodeUnknownSync(Row)(row).value)],
            throughSeq: 0,
          }).events;

          if (!event) {
            throw new Error("Persisted event missing");
          }

          return event;
        }
      ),
    get: (sender, tid) => {
      const value = firstValue(
        sql,
        "SELECT value FROM messages WHERE sender=? AND tid=?",
        sender,
        tid
      );

      return value === undefined
        ? undefined
        : Schema.decodeUnknownSync(Persisted)(JSON.parse(value));
    },
    lastAckAt: () => {
      const value = firstValue(
        sql,
        "SELECT value FROM metadata WHERE key='lastAckAt'"
      );

      return value === "" ? undefined : value;
    },
    lease: () => {
      const value = firstValue(
        sql,
        "SELECT value FROM lease WHERE singleton=1"
      );

      return value === undefined
        ? undefined
        : Schema.decodeUnknownSync(Lease)(JSON.parse(value));
    },
    listing: () => {
      const value = firstValue(
        sql,
        "SELECT value FROM metadata WHERE key='waitingListing'"
      );

      return value === undefined
        ? undefined
        : Schema.decodeUnknownSync(Schema.fromJsonString(Listing))(value);
    },
    openLetters: (limit) =>
      Array.from(
        sql.exec(
          `SELECT sender, json_extract(value,'$.envelope.aad.expiresAt') AS expiresAt FROM messages
            WHERE json_extract(value,'$.current.state') IN ('accepted','queued','delivered')
              AND (json_extract(value,'$.current.delegatedTo') IS NULL OR json_extract(value,'$.delegationPending') IS NOT NULL)
            LIMIT ?`,
          limit
        ),
        (row) => Schema.decodeUnknownSync(OpenLetter)(row)
      ),
    pendingDelegations: () =>
      Array.from(
        sql.exec(
          "SELECT value FROM messages WHERE json_extract(value,'$.delegationPending') IS NOT NULL ORDER BY json_extract(value,'$.admission.seq') LIMIT 100"
        ),
        (row) =>
          Schema.decodeUnknownSync(Persisted)(
            JSON.parse(Schema.decodeUnknownSync(Row)(row).value)
          )
      ),
    quietBacklog: (since, { messageId, senderDid }) => {
      const [row] = [
        ...sql.exec(
          `SELECT count(*) AS count, min(at) AS oldestAt FROM (
            SELECT json_extract(value,'$.admission.recordedAt') AS at FROM messages
            WHERE json_extract(value,'$.current.state') IN ('accepted','queued','delivered')
              AND json_extract(value,'$.current.woke') = 0
              AND json_extract(value,'$.current.wakeReason') IS NOT 'data'
              AND json_extract(value,'$.current.delegatedTo') IS NULL
              AND at > ?
              AND NOT (sender = ? AND tid = ?) LIMIT 1000)`,
          since,
          senderDid,
          messageId
        ),
      ];

      const { count, oldestAt } = Schema.decodeUnknownSync(BacklogRow)(row);

      return oldestAt === null ? undefined : { count, oldestAt };
    },
    recipient: () =>
      firstValue(sql, "SELECT value FROM metadata WHERE key='recipient'") ?? "",
    retirement: () => {
      const value = firstValue(
        sql,
        "SELECT value FROM metadata WHERE key='retirement'"
      );

      return value === undefined
        ? undefined
        : Schema.decodeUnknownSync(Schema.fromJsonString(Retirement))(value);
    },
    unreadThrough: (through, limit) =>
      readMessages(
        sql,
        "SELECT value FROM messages WHERE json_extract(value,'$.current.state') IN ('accepted','queued','delivered') AND json_extract(value,'$.admission.seq') <= ? ORDER BY json_extract(value,'$.admission.seq') ASC LIMIT ?",
        through,
        limit
      ),
    waitingThrough: (through, limit) =>
      readMessages(
        sql,
        "SELECT value FROM messages WHERE json_extract(value,'$.current.state') IN ('accepted','queued','delivered') AND json_extract(value,'$.admission.seq') <= ? ORDER BY json_extract(value,'$.admission.seq') DESC LIMIT ?",
        through,
        limit
      ),
    watermark: () => {
      const [row] = [
        ...sql.exec("SELECT COALESCE(MAX(seq),0) AS value FROM events"),
      ];

      return Schema.decodeUnknownSync(NumberRow)(row).value;
    },
  };

  const transaction: Transaction = {
    ...reader,
    append: (event: Event) => {
      sql.exec(
        "INSERT INTO events (seq,value) VALUES (?,?)",
        Schema.decodeUnknownSync(NumberRow)({ value: event.seq }).value,
        JSON.stringify(
          Schema.encodeSync(EventSchema)({ events: [event], throughSeq: 0 })
            .events[0]
        )
      );
    },
    nextPosition: eventPositions(reader.watermark),
    put: (message: Message) => {
      sql.exec(
        "INSERT INTO messages (sender,tid,value) VALUES (?,?,?) ON CONFLICT(sender,tid) DO UPDATE SET value=excluded.value",
        message.admission.message.senderDid,
        message.admission.message.messageId,
        JSON.stringify(Schema.encodeSync(Persisted)(message))
      );
    },
    setAttentionPreferences: (prefs) => {
      sql.exec(
        "INSERT INTO metadata (key,value) VALUES ('attentionPreferences',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        Schema.encodeSync(Schema.fromJsonString(Prefs.Main))(prefs)
      );
    },
    setAttentionStatus: (status) => {
      sql.exec(
        "INSERT INTO metadata (key,value) VALUES ('attentionStatus',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        Schema.encodeSync(Schema.fromJsonString(Status.Main))(status)
      );
    },
    setDocument: (document) => {
      sql.exec(
        "INSERT INTO metadata (key,value) VALUES ('didDocument',?)",
        JSON.stringify(Schema.encodeSync(Defs.DidDocument)(document))
      );
    },
    setLease: (lease) => {
      sql.exec(
        "INSERT INTO lease (singleton,value) VALUES (1,?) ON CONFLICT(singleton) DO UPDATE SET value=excluded.value",
        JSON.stringify(lease)
      );
    },
    setListing: (listing) => {
      sql.exec(
        "INSERT INTO metadata (key,value) VALUES ('waitingListing',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        Schema.encodeSync(Schema.fromJsonString(Listing))(listing)
      );
    },
    setRetirement: (retirement) => {
      if (retirement === undefined) {
        sql.exec("DELETE FROM metadata WHERE key='retirement'");

        return;
      }

      sql.exec(
        "INSERT INTO metadata (key,value) VALUES ('retirement',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        Schema.encodeSync(Schema.fromJsonString(Retirement))(retirement)
      );
    },
  };

  const run = <A>(
    operation: (tx: Transaction, stage: () => NameStateValue) => A,
    now?: number
  ) => {
    const appended: Event[] = [];
    let staged: NameStateValue | undefined;
    let notify = false;

    const perform = () => {
      appended.length = 0;
      staged = undefined;
      notify = false;
      let changed = false;

      const stage = () => {
        if (now === undefined) {
          throw new Error("Standing write requires a standing transaction");
        }

        staged ??= writeNameState(sql, transaction, now);

        return staged;
      };

      const result = operation(
        {
          ...transaction,
          append: (event) => {
            transaction.append(event);
            appended.push(event);
          },
          put: (message) => {
            if (
              message.delegationPending !== undefined ||
              (appended.length === 0 &&
                transaction.get(
                  message.admission.message.senderDid,
                  message.admission.message.messageId
                )?.delegationPending !== undefined)
            ) {
              notify = true;
            }

            transaction.put(message);
          },
          setLease: (lease) => {
            changed = true;
            transaction.setLease(lease);
          },
          setRetirement: (retirement) => {
            changed = true;
            transaction.setRetirement(retirement);
          },
        },
        stage
      );

      if (changed && (now !== undefined || storage !== undefined)) {
        stage();
      }

      for (const event of appended) {
        if (!Schema.is(AttentionReceipt.Main)(event)) {
          const entry = projectTraffic(transaction, event, delegation);
          sql.exec(
            "INSERT INTO traffic_outbox (seq,value) VALUES (?,?)",
            entry.recipientSeq,
            JSON.stringify(entry)
          );
        }
      }

      notify ||= changed || appended.length > 0 || staged !== undefined;

      return result;
    };

    const commit =
      storage === undefined
        ? storageOperation(() => sql.transaction(perform))
        : Effect.tryPromise({
            catch: (error) =>
              Schema.is(XrpcFailure)(error)
                ? error
                : failure("MailboxUnavailable", 503),
            // oxlint-disable-next-line typescript/promise-function-async -- Preserve provider event context.
            try: () => storage.transaction(perform, () => notify),
          });

    return commit.pipe(
      Effect.tap(() =>
        notify
          ? storageOperation(() => committed?.(appended, transaction.lease()))
          : Effect.void
      )
    );
  };

  return Layer.succeed(
    MailboxStore,
    MailboxStore.of({
      cursorSecret: () => new Uint8Array(secret),
      readTransaction: (operation) =>
        storageOperation(() => sql.transaction(() => operation(reader))),
      standingTransaction: (now, operation) =>
        Effect.suspend(() => run(operation, now)),
      transaction: (operation) => Effect.suspend(() => run(operation)),
    })
  );
};
