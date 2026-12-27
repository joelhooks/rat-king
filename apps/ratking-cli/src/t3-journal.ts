import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";

import { Effect, Schema } from "effect";

import type { VerdictTag } from "./t3-attend.ts";
import { local } from "./t3-wake.ts";
import type { AcceptedWake, SavedMail, wakeCheck } from "./t3-wake.ts";

const Integer = (key: string) =>
  Schema.decodeUnknownSync(Schema.Struct({ [key]: Schema.Int }));

const Attempt = Schema.Struct({
  answered: Schema.Literals([0, 1]),
  attempted: Schema.Int,
  marker: Schema.NullOr(Schema.String),
  quiet: Schema.Literals([0, 1]),
  settle: Schema.String,
});

const Observed = Schema.Struct({
  dueAt: Schema.NullOr(Schema.Int),
  seenAt: Schema.Int,
});

const Flag = Schema.Literals([0, 1]);

const Unread = Schema.Struct({
  askExpiresAt: Schema.NullOr(Schema.String),
  kind: Schema.NullOr(Schema.String),
  mailId: Schema.String,
  messageId: Schema.String,
  prioritySender: Flag,
  quiet: Schema.NullOr(Schema.Int),
  role: Schema.NullOr(Schema.Literals(["to", "copy"])),
  seenAt: Schema.Int,
  sender: Schema.NullOr(Schema.String),
  seq: Schema.NullOr(Schema.Int),
  settle: Schema.String,
  urgent: Flag,
  wokenAt: Schema.NullOr(Schema.Int),
});

export type UnreadMail = typeof Unread.Type;

const UnreadBatch = Schema.Struct({
  ids: Schema.fromJsonString(Schema.Array(Schema.String)),
  messageId: Schema.String,
  quiet: Flag,
  settle: Schema.String,
});

const savedPrefix = "next:";

export const savedSettle = (mailId: string) => `${savedPrefix}${mailId}`;

export const isSavedSettle = (settle: string) => settle.startsWith(savedPrefix);

const unclearLetters = `SELECT 'tried-again:' || letter.value AS letter
  FROM deliveries, json_each(CASE json_array_length(ids) WHEN 0 THEN json_array(settle) ELSE ids END) letter
  WHERE name = :name AND settle = :settle AND receipt IS NULL`;

export type HourlyNotice =
  | "overdue-at"
  | "stranded-at"
  | "stranded-urgent-at"
  | "urgent-rate-at";

export const noticeAt = (kind: HourlyNotice, now: number) => `${kind}:${now}`;

const Sender = Schema.Struct({ count: Schema.Int, sender: Schema.String });

const isSaved = "settle >= 'next:' AND settle < 'next;'";

const isUnread = `${isSaved} AND json_extract(receipt, '$.delivery') = 'stored' AND json_extract(receipt, '$.runId') IS NULL`;

const Text = Schema.NullOr(Schema.String);

const Whole = Schema.NullOr(Schema.Int);

export const StoredMail = Schema.Struct({
  acceptedAt: Whole,
  askExpiresAt: Text,
  dismissed: Schema.Int,
  dueAt: Whole,
  kind: Text,
  mailId: Schema.String,
  messageId: Text,
  quiet: Whole,
  reason: Schema.String,
  replyAll: Text,
  role: Schema.NullOr(Schema.Literals(["to", "copy"])),
  runId: Text,
  seenAt: Schema.Int,
  sender: Text,
  senderLabel: Text,
  seq: Whole,
  summary: Text,
  verdict: Schema.Literals(["Now", "Next", "Later", "Never"]),
});

export interface MailRow {
  readonly mailId: string;
  readonly answer?: { readonly parent: string; readonly signer: string };
  readonly seq: number;
  readonly sender: string;
  readonly senderDid: string;
  readonly senderLabel?: string;
  readonly role: "to" | "copy";
  readonly quiet: boolean;
  readonly verdict: VerdictTag;
  readonly reason: string;
  readonly window?: number;
  readonly summary: string;
  readonly kind: string;
  readonly askExpiresAt?: string;
  readonly replyAll: readonly string[];
}

const KeptFrom = Schema.Struct({ did: Text, name: Text });

const decodeDisposition = Schema.decodeUnknownSync(
  Schema.Struct({
    disposition: Schema.Literals(["accepted", "dismissed", "quarantined"]),
  })
);

const labelArrives =
  "t3_mail.sender_label IS NULL AND excluded.sender_label IS NOT NULL AND t3_mail.sender IS excluded.sender";

const upsertMail = `INSERT INTO t3_mail (name, mail_id, seq, seen_at, sender, role, quiet, verdict, reason,
  digest_due_at, summary, kind, ask_expires_at, reply_all, sender_label, sender_did)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(name, mail_id) DO UPDATE SET verdict = excluded.verdict, reason = excluded.reason,
  digest_due_at = COALESCE(t3_mail.digest_due_at, excluded.digest_due_at),
  sender_label = CASE WHEN ${labelArrives} THEN excluded.sender_label ELSE t3_mail.sender_label END
  WHERE t3_mail.accepted_at IS NULL AND (t3_mail.verdict IS NOT excluded.verdict
    OR t3_mail.reason IS NOT excluded.reason
    OR (t3_mail.digest_due_at IS NULL AND excluded.digest_due_at IS NOT NULL)
    OR (${labelArrives}))`;

const longestRetry = 900_000;

const retryAt = (now: number, count: number) =>
  now + Math.min(longestRetry, 15_000 * 2 ** (count - 1));

const savedTimes = `(
  SELECT seen_at AS at FROM t3_mail WHERE name = :name
  UNION SELECT attempted FROM deliveries WHERE name = :name
  UNION SELECT json_extract(receipt, '$.readAt') FROM deliveries WHERE name = :name
  UNION SELECT attempted FROM t3_backoffs WHERE name = :name
  UNION SELECT until_ms - ${longestRetry} FROM t3_outage WHERE name = :name
  UNION SELECT accepted_at FROM t3_urgent WHERE name = :name)`;

const moves = [
  `UPDATE t3_mail SET seen_at = :to, digest_due_at = digest_due_at - seen_at + :to
    WHERE name = :name AND seen_at = :at`,
  "UPDATE deliveries SET attempted = :to WHERE name = :name AND attempted = :at",
  `UPDATE deliveries SET receipt = json_set(receipt, '$.readAt', :to)
    WHERE name = :name AND json_extract(receipt, '$.readAt') = :at`,
  `UPDATE t3_backoffs SET attempted = :to, until_ms = until_ms - attempted + :to
    WHERE name = :name AND attempted = :at`,
  `UPDATE t3_outage SET until_ms = :to + ${longestRetry}
    WHERE name = :name AND until_ms - ${longestRetry} = :at`,
  "UPDATE t3_urgent SET accepted_at = :to WHERE name = :name AND accepted_at = :at",
];

const longestStep = 86_400_000;

export const journal = (db: DatabaseSync) => {
  const statements = new Map<string, StatementSync>();

  const prepare = (sql: string) => {
    const cached = statements.get(sql);

    if (cached !== undefined) {
      return cached;
    }

    const fresh = db.prepare(sql);

    statements.set(sql, fresh);

    return fresh;
  };

  const writeMail = (name: string, row: MailRow, now: number) => {
    if (row.answer !== undefined) {
      prepare(
        "INSERT OR IGNORE INTO t3_answers(name, mail_id, parent, signer) VALUES (?, ?, ?, ?)"
      ).run(name, row.mailId, row.answer.parent, row.answer.signer);
    }

    prepare(upsertMail).run(
      name,
      row.mailId,
      row.seq,
      now,
      row.sender,
      row.role,
      row.quiet ? 1 : 0,
      row.verdict,
      row.reason,
      row.window === undefined ? null : now + row.window,
      row.summary,
      row.kind,
      row.askExpiresAt ?? null,
      JSON.stringify(row.replyAll),
      row.senderLabel ?? null,
      row.senderDid
    );
  };

  const transaction = <A>(run: () => A) => {
    db.exec("BEGIN IMMEDIATE");

    try {
      const result = run();

      db.exec("COMMIT");

      return result;
    } catch (error) {
      db.exec("ROLLBACK");

      throw error;
    }
  };

  const stores = (column: "sender_did" | "sender_label") =>
    prepare("SELECT 1 FROM pragma_table_info('t3_mail') WHERE name = ?").get(
      column
    ) !== undefined;

  const enableWal = local(
    "Could not enable WAL for the T3 delivery journal",
    () => {
      db.exec("PRAGMA busy_timeout = 5000");
      const mode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;

      if (mode !== "wal" && !(mode === "memory" && db.location() === null)) {
        throw new Error("SQLite refused WAL mode");
      }
    }
  );

  const init = local("Could not initialize T3 delivery journal", () => {
    db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS deliveries (
        name TEXT NOT NULL, settle TEXT NOT NULL, attempted INTEGER NOT NULL,
        ids TEXT NOT NULL, checks TEXT NOT NULL, receipt TEXT,
        PRIMARY KEY(name, settle)
      );
      CREATE INDEX IF NOT EXISTS deliveries_by_attempt ON deliveries(name, attempted);
      CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(name) WHERE receipt IS NULL;
      CREATE TABLE IF NOT EXISTS t3_urgent (name TEXT PRIMARY KEY, accepted_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS t3_backoffs (
        name TEXT NOT NULL, attempted INTEGER NOT NULL, until_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS t3_backoffs_by_name ON t3_backoffs(name, attempted);
      CREATE TABLE IF NOT EXISTS t3_backoff_streak (
        name TEXT PRIMARY KEY, count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS t3_outage (
        name TEXT PRIMARY KEY, count INTEGER NOT NULL, until_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS t3_seen (
        name TEXT NOT NULL, id TEXT NOT NULL, disposition TEXT NOT NULL, PRIMARY KEY(name, id)
      );
      CREATE TABLE IF NOT EXISTS t3_answer_epoch (singleton INTEGER PRIMARY KEY, since INTEGER NOT NULL);
      INSERT OR IGNORE INTO t3_answer_epoch VALUES (1, CAST(unixepoch('subsec') * 1000 AS INTEGER));
      CREATE TABLE IF NOT EXISTS t3_answers (
        name TEXT NOT NULL, mail_id TEXT NOT NULL, parent TEXT NOT NULL, signer TEXT NOT NULL,
        PRIMARY KEY(name, mail_id)
      );
      CREATE INDEX IF NOT EXISTS t3_answers_parent ON t3_answers(name, parent, signer);
      CREATE TABLE IF NOT EXISTS t3_cursor (name TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS t3_notices (name TEXT NOT NULL, notice TEXT NOT NULL, PRIMARY KEY(name, notice));
      CREATE TRIGGER IF NOT EXISTS t3_acceptance_seen AFTER UPDATE OF receipt ON deliveries
      WHEN NEW.receipt IS NOT NULL BEGIN
        INSERT OR IGNORE INTO t3_seen SELECT NEW.name, value, 'accepted' FROM json_each(NEW.ids);
        DELETE FROM t3_backoff_streak WHERE name = NEW.name;
      END;
      INSERT OR IGNORE INTO t3_seen SELECT name, value, 'accepted'
        FROM deliveries, json_each(deliveries.ids) WHERE receipt IS NOT NULL;
      CREATE TABLE IF NOT EXISTS t3_mail (
        name TEXT NOT NULL, mail_id TEXT NOT NULL, seq INTEGER, seen_at INTEGER NOT NULL,
        sender TEXT, role TEXT, quiet INTEGER, verdict TEXT NOT NULL, reason TEXT NOT NULL,
        digest_due_at INTEGER, summary TEXT, kind TEXT, ask_expires_at TEXT, reply_all TEXT,
        run_id TEXT, message_id TEXT, accepted_at INTEGER,
        PRIMARY KEY(name, mail_id)
      );
      INSERT OR IGNORE INTO t3_mail (name, mail_id, seen_at, verdict, reason, run_id, message_id, accepted_at)
        SELECT name, value, attempted, 'Now', 'legacy: relay woke on all held mail',
          json_extract(receipt, '$.runId'), json_extract(receipt, '$.messageId'), attempted
        FROM deliveries, json_each(deliveries.ids) WHERE receipt IS NOT NULL
        ORDER BY attempted, json_each.key;
    `);

    transaction(() => {
      for (const column of ["sender_label", "sender_did"] as const) {
        if (!stores(column)) {
          db.exec(`ALTER TABLE t3_mail ADD COLUMN ${column} TEXT`);
        }
      }
    });
  });

  return {
    answered: (name: string, settle: string) =>
      local("Could not record T3 answering a pending question", () => {
        prepare(
          "UPDATE deliveries SET checks = json_set(checks, '$.answered', 1) WHERE name = ? AND settle = ? AND receipt IS NULL"
        ).run(name, settle);
      }),
    answers: (name: string, parent: string, signer: string) =>
      local("Could not verify T3 reply records", () => {
        const { since } = Schema.decodeUnknownSync(
          Schema.Struct({ since: Schema.Int })
        )(
          prepare("SELECT since FROM t3_answer_epoch WHERE singleton = 1").get()
        );

        const replies = Schema.decodeUnknownSync(
          Schema.Array(
            Schema.Struct({
              mailId: Schema.NonEmptyString,
              messageId: Text,
              runId: Text,
            })
          )
        )(
          prepare(`SELECT a.mail_id AS mailId, m.run_id AS runId, m.message_id AS messageId
            FROM t3_answers a JOIN t3_mail m ON m.name = a.name AND m.mail_id = a.mail_id
            WHERE a.name = ? AND a.parent = ? AND a.signer = ?`).all(
            name,
            parent,
            signer
          )
        );

        return { replies, since };
      }),
    backoff: (name: string, settle: string, now: number) =>
      local("Could not record T3 send backoff", () => {
        db.exec("BEGIN IMMEDIATE");

        try {
          const streak = prepare(
            `INSERT INTO t3_backoff_streak VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET count = count + 1 RETURNING count`
          ).get(name);

          const count = Integer("count")(streak).count ?? 1;

          prepare("DELETE FROM t3_outage WHERE name = ?").run(name);
          prepare("INSERT INTO t3_backoffs VALUES (?, ?, ?)").run(
            name,
            now,
            retryAt(now, count)
          );
          prepare(
            "DELETE FROM deliveries WHERE name = ? AND settle = ? AND receipt IS NULL"
          ).run(name, settle);
          prepare("DELETE FROM t3_backoffs WHERE attempted <= ?").run(
            now - 3_600_000
          );
          db.exec("COMMIT");

          return count;
        } catch (error) {
          db.exec("ROLLBACK");

          throw error;
        }
      }),
    begin: (
      name: string,
      checks: NonNullable<ReturnType<typeof wakeCheck>>,
      ids: readonly string[],
      marker: string,
      {
        prioritySender = false,
        quiet = false,
        startsSaved = false,
        urgent = false,
        urgentIds,
      }: {
        readonly prioritySender?: boolean;
        readonly quiet?: boolean;
        readonly startsSaved?: boolean;
        readonly urgent?: boolean;
        readonly urgentIds?: readonly string[];
      } = {}
    ) =>
      local(
        "Could not write T3 attempt",
        () =>
          prepare(
            "INSERT OR IGNORE INTO deliveries VALUES (?, ?, ?, ?, ?, NULL)"
          ).run(
            name,
            checks.settledRun,
            checks.checkedAt,
            JSON.stringify(ids),
            JSON.stringify({
              ...checks,
              marker,
              prioritySender,
              quiet,
              startsSaved,
              urgent,
              urgentIds,
            })
          ).changes === 1
      ),
    checkpoint: (name: string, seq: number) =>
      local("Could not persist T3 reader cursor", () => {
        prepare(
          "INSERT INTO t3_cursor VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET seq = excluded.seq WHERE seq < excluded.seq"
        ).run(name, seq);
      }),
    clear: (name: string, settle: string) =>
      local("Could not clear reviewed T3 attempt", () => {
        prepare(
          "DELETE FROM deliveries WHERE name = ? AND settle = ? AND receipt IS NULL"
        ).run(name, settle);
      }),
    cursor: (name: string) =>
      local("Could not read T3 reader cursor", () => {
        const row = prepare("SELECT seq FROM t3_cursor WHERE name = ?").get(
          name
        );

        return row === undefined ? 0 : (Integer("seq")(row).seq ?? 0);
      }),
    dismiss: (name: string, row: MailRow, now: number) =>
      local("Could not record dismissed T3 mail", () => {
        transaction(() => {
          writeMail(name, row, now);
          prepare(
            "INSERT OR IGNORE INTO t3_seen VALUES (?, ?, 'dismissed')"
          ).run(name, row.mailId);
        });
      }),
    finish: (
      name: string,
      settle: string,
      receipt:
        | AcceptedWake
        | SavedMail
        | {
            readonly runId: string;
            readonly threadId: string;
            readonly delivery: "reconciled";
          },
      acceptedAt: number
    ) =>
      local("Could not persist T3 acceptance", () => {
        transaction(() => {
          prepare(
            `UPDATE t3_mail SET run_id = ?, message_id = ?, accepted_at = ?
            WHERE name = ? AND accepted_at IS NULL AND mail_id IN (SELECT value FROM json_each(
              (SELECT ids FROM deliveries WHERE name = ? AND settle = ? AND receipt IS NULL)))`
          ).run(
            "runId" in receipt ? receipt.runId : null,
            "messageId" in receipt ? (receipt.messageId ?? null) : null,
            acceptedAt,
            name,
            name,
            settle
          );
          prepare(
            "UPDATE deliveries SET receipt = ? WHERE name = ? AND settle = ? AND receipt IS NULL"
          ).run(JSON.stringify(receipt), name, settle);

          prepare("DELETE FROM t3_outage WHERE name = ?").run(name);
          prepare(`INSERT INTO t3_urgent SELECT name, ? FROM deliveries
            WHERE name = ? AND settle = ? AND json_extract(checks, '$.urgent') IS 1 AND NOT (${isSaved})
            ON CONFLICT(name) DO UPDATE SET accepted_at = MAX(accepted_at, excluded.accepted_at)`).run(
            acceptedAt,
            name,
            settle
          );
        });
      }),
    init: Effect.andThen(enableWal, init),
    keptFrom: (name: string, mailId: string) =>
      local("Could not read who sent journaled T3 mail", () => {
        const row = Schema.decodeUnknownSync(Schema.UndefinedOr(KeptFrom))(
          prepare(
            "SELECT sender_did AS did, sender AS name FROM t3_mail WHERE name = ? AND mail_id = ?"
          ).get(name, mailId)
        );

        if (row !== undefined) {
          return {
            ...(row.did === null ? undefined : { did: row.did }),
            ...(row.name === null ? undefined : { name: row.name }),
          };
        }

        const settled = prepare(
          "SELECT 1 FROM t3_seen WHERE name = ? AND id = ?"
        ).get(name, mailId);

        return settled === undefined ? undefined : {};
      }),
    lastNotice: (name: string, kind: HourlyNotice, now: number) =>
      local("Could not read the last T3 relay notice", () => {
        const row = prepare(
          `SELECT MAX(at) AS at FROM (
            SELECT CAST(substr(notice, ?) AS INTEGER) AS at
            FROM t3_notices WHERE name = ? AND notice >= ? AND notice < ?
          ) WHERE at <= ?`
        ).get(kind.length + 2, name, `${kind}:`, `${kind};`, now);

        return Schema.decodeUnknownSync(Schema.Struct({ at: Whole }))(row).at;
      }),
    mail: (name: string) =>
      local("Could not read T3 mail journal", () =>
        Schema.decodeUnknownSync(Schema.Array(StoredMail))(
          prepare(
            `SELECT mail_id AS mailId, seq, seen_at AS seenAt, sender, role, quiet, verdict, reason,
              ${stores("sender_label") ? "sender_label" : "NULL"} AS senderLabel,
              digest_due_at AS dueAt, summary, kind, ask_expires_at AS askExpiresAt, reply_all AS replyAll,
              run_id AS runId, message_id AS messageId, accepted_at AS acceptedAt,
              EXISTS (SELECT 1 FROM t3_seen WHERE t3_seen.name = t3_mail.name AND t3_seen.id = t3_mail.mail_id
                AND t3_seen.disposition = 'dismissed') AS dismissed
              FROM t3_mail WHERE name = ? ORDER BY seen_at, seq, rowid`
          ).all(name)
        )
      ),
    moveBack: (name: string, now: number) =>
      local("Could not move back times saved by a wrong clock", () =>
        transaction(() => {
          const later = Schema.decodeUnknownSync(
            Schema.Array(Schema.Struct({ at: Schema.Int }))
          )(
            prepare(
              `SELECT at FROM ${savedTimes} WHERE at > :now ORDER BY at`
            ).all({ name, now })
          );

          const ahead = (later.at(-1)?.at ?? now) - now;

          if (ahead === 0 || ahead > longestStep) {
            return { ahead, rows: 0, tooFar: ahead > 0 };
          }

          const latestRight = Schema.decodeUnknownSync(
            Schema.Struct({ at: Whole })
          )(
            prepare(
              `SELECT MAX(at) AS at FROM ${savedTimes} WHERE at <= :now`
            ).get({ name, now })
          ).at;

          let last = latestRight ?? Number.NEGATIVE_INFINITY;
          let rows = 0;

          for (const { at } of later) {
            last = Math.max(last + 1, at - ahead);

            for (const sql of moves) {
              rows += Number(prepare(sql).run({ at, name, to: last }).changes);
            }
          }

          return { ahead, rows, tooFar: false };
        })
      ),
    noted: (name: string, key: string) =>
      local("Could not write T3 alarm journal", () => {
        prepare("INSERT OR IGNORE INTO t3_notices VALUES (?, ?)").run(
          name,
          key
        );
      }),
    notice: (name: string, key: string) =>
      local(
        "Could not read T3 alarm journal",
        () =>
          prepare("SELECT 1 FROM t3_notices WHERE name = ? AND notice = ?").get(
            name,
            key
          ) !== undefined
      ),
    observe: (name: string, row: MailRow, now: number) =>
      local("Could not record held T3 mail", () => {
        writeMail(name, row, now);

        const observed = Schema.decodeUnknownSync(Observed)(
          prepare(
            "SELECT seen_at AS seenAt, digest_due_at AS dueAt FROM t3_mail WHERE name = ? AND mail_id = ?"
          ).get(name, row.mailId)
        );

        return observed.dueAt === null
          ? { seenAt: observed.seenAt }
          : { dueAt: observed.dueAt, seenAt: observed.seenAt };
      }),
    quarantine: (name: string, id: string) =>
      local("Could not quarantine unverified T3 mail", () => {
        prepare(
          "INSERT OR IGNORE INTO t3_seen VALUES (?, ?, 'quarantined')"
        ).run(name, id);
      }),
    read: (name: string, settle: string, runId: string, now: number) =>
      local("Could not record the T3 turn that read saved mail", () => {
        prepare(
          `UPDATE deliveries SET receipt = json_set(receipt, '$.runId', ?, '$.readAt', ?)
            WHERE name = ? AND settle = ? AND json_extract(receipt, '$.delivery') = 'stored'`
        ).run(runId, now, name, settle);
      }),
    release: (name: string, settle: string) =>
      local("Could not release an unclear T3 attempt", () => {
        transaction(() => {
          prepare(
            `INSERT OR IGNORE INTO t3_notices SELECT :name, letter FROM (${unclearLetters})`
          ).run({ name, settle });
          prepare(
            "DELETE FROM deliveries WHERE name = ? AND settle = ? AND receipt IS NULL"
          ).run(name, settle);
        });
      }),
    released: (name: string, settle: string) =>
      local(
        "Could not read whether an unclear T3 attempt was tried again",
        () =>
          prepare(
            `SELECT 1 FROM t3_notices WHERE name = :name AND notice IN (SELECT letter FROM (${unclearLetters})) LIMIT 1`
          ).get({ name, settle }) !== undefined
      ),
    seen: (name: string, id: string) =>
      local("Could not read T3 mail disposition", () => {
        const row = prepare(
          "SELECT disposition FROM t3_seen WHERE name = ? AND id = ?"
        ).get(name, id);

        return row === undefined ? null : decodeDisposition(row).disposition;
      }),
    state: (name: string, now: number) =>
      local("Could not read T3 delivery journal", () => {
        const uncertain =
          prepare(
            "SELECT 1 FROM deliveries WHERE name = ? AND receipt IS NULL LIMIT 1"
          ).get(name) !== undefined;

        const recent = prepare(`SELECT
        (SELECT COUNT(*) FROM deliveries WHERE name = ? AND attempted > ? AND NOT (${isSaved})
          AND json_extract(checks, '$.urgent') IS NOT 1) +
        (SELECT COUNT(*) FROM t3_backoffs WHERE name = ? AND attempted > ?) AS count`).get(
          name,
          now - 3_600_000,
          name,
          now - 3_600_000
        );

        const deadline = prepare(
          `SELECT COALESCE(MAX(until_ms), 0) AS deadline FROM (
            SELECT until_ms FROM t3_backoffs WHERE name = ?
            UNION ALL SELECT until_ms FROM t3_outage WHERE name = ?
          )`
        ).get(name, name);

        return {
          deadline: Integer("deadline")(deadline).deadline ?? 0,
          recent: Integer("count")(recent).count ?? 0,
          uncertain,
        };
      }),
    unavailable: (name: string, settle: string, now: number) =>
      local("Could not defer T3 wake during outage", () => {
        transaction(() => {
          const previous = prepare(
            "SELECT count FROM t3_outage WHERE name = ?"
          ).get(name);

          const count =
            previous === undefined
              ? 1
              : (Integer("count")(previous).count ?? 0) + 1;

          prepare("INSERT OR REPLACE INTO t3_outage VALUES (?, ?, ?)").run(
            name,
            count,
            retryAt(now, count)
          );
          prepare(
            "DELETE FROM deliveries WHERE name = ? AND settle = ? AND receipt IS NULL"
          ).run(name, settle);
        });
      }),
    uncertain: (name: string) =>
      local("Could not read unresolved T3 attempt", () => {
        const row = prepare(
          "SELECT settle, attempted, json_extract(checks, '$.marker') AS marker, json_extract(checks, '$.answered') IS 1 AS answered, json_extract(checks, '$.quiet') IS 1 AS quiet FROM deliveries WHERE name = ? AND receipt IS NULL LIMIT 1"
        ).get(name);

        return row === undefined
          ? null
          : Schema.decodeUnknownSync(Attempt)(row);
      }),
    unread: (name: string) =>
      local("Could not read mail saved in T3", () => {
        if (
          prepare(
            `SELECT 1 FROM deliveries WHERE name = ? AND ${isUnread} LIMIT 1`
          ).get(name) === undefined
        ) {
          return [];
        }

        return Schema.decodeUnknownSync(Schema.Array(Unread))(
          prepare(
            `SELECT saved.settle, saved.messageId, saved.prioritySender,
              CASE WHEN saved.urgentIds IS NULL THEN saved.urgent
                ELSE t3_mail.mail_id IN (SELECT value FROM json_each(saved.urgentIds)) END AS urgent,
              t3_mail.mail_id AS mailId, t3_mail.role AS role, t3_mail.kind AS kind, t3_mail.quiet AS quiet, t3_mail.seen_at AS seenAt, t3_mail.sender AS sender, t3_mail.seq AS seq, t3_mail.ask_expires_at AS askExpiresAt,
              (SELECT MAX(turn.attempted) FROM deliveries turn
                WHERE turn.name = saved.name AND turn.receipt IS NOT NULL AND turn.attempted >= saved.attempted
                AND json_extract(turn.checks, '$.startsSaved') IS 1
                AND NOT EXISTS (SELECT 1 FROM deliveries done WHERE done.name = saved.name AND ${isSaved}
                  AND json_extract(done.receipt, '$.readAt') > turn.attempted)) AS wokenAt
              FROM (SELECT name, settle, attempted, ids, json_extract(receipt, '$.messageId') AS messageId,
                json_extract(checks, '$.urgent') IS 1 AS urgent,
                json_extract(checks, '$.urgentIds') AS urgentIds,
                json_extract(checks, '$.prioritySender') IS 1 AS prioritySender
                FROM deliveries WHERE name = ? AND ${isUnread}) saved, json_each(saved.ids) item
              JOIN t3_mail ON t3_mail.name = saved.name AND t3_mail.mail_id = item.value AND t3_mail.verdict = 'Now'
              ORDER BY saved.attempted, t3_mail.seen_at, t3_mail.seq`
          ).all(name)
        );
      }),
    unreadBatches: (name: string) =>
      local("Could not read what is saved in T3", () =>
        Schema.decodeUnknownSync(Schema.Array(UnreadBatch))(
          prepare(
            `SELECT settle, ids, json_extract(receipt, '$.messageId') AS messageId,
              json_extract(checks, '$.quiet') IS 1 AS quiet FROM deliveries WHERE name = ? AND ${isUnread}`
          ).all(name)
        )
      ),
    urgentHour: (name: string, now: number) =>
      local("Could not count urgent T3 turns", () => {
        const turns = `FROM deliveries WHERE name = ? AND attempted > ? AND receipt IS NOT NULL
          AND NOT (${isSaved}) AND json_extract(checks, '$.urgent') IS 1`;

        const since = now - 3_600_000;

        const count = prepare(`SELECT COUNT(*) AS count ${turns}`).get(
          name,
          since
        );

        const senders =
          prepare(`SELECT t3_mail.sender AS sender, COUNT(*) AS count
          FROM (SELECT name, COALESCE(json_extract(checks, '$.urgentIds'), ids) AS urgentIds ${turns}) turn,
            json_each(turn.urgentIds) item
          JOIN t3_mail ON t3_mail.name = turn.name AND t3_mail.mail_id = item.value AND t3_mail.sender IS NOT NULL
          GROUP BY t3_mail.sender ORDER BY COUNT(*) DESC, t3_mail.sender LIMIT 2`).all(
            name,
            since
          );

        return {
          count: Integer("count")(count).count ?? 0,
          senders: Schema.decodeUnknownSync(Schema.Array(Sender))(senders),
        };
      }),
    urgentLimited: (name: string, now: number) =>
      local(
        "Could not read T3 urgent delivery rate",
        () =>
          prepare(
            "SELECT 1 FROM t3_urgent WHERE name = ? AND accepted_at > ?"
          ).get(name, now - 60_000) !== undefined
      ),
  };
};

export const openJournal = (state: string) =>
  Effect.acquireRelease(
    local(
      "Could not open the T3 delivery journal",
      () => new DatabaseSync(`${state}/wake.sqlite`)
    ),
    (db) =>
      Effect.sync(() => {
        db.close();
      })
  ).pipe(Effect.map(journal));

export const openJournalReadOnly = (state: string) =>
  Effect.acquireRelease(
    local(
      "Could not open the T3 delivery journal",
      () => new DatabaseSync(`${state}/wake.sqlite`, { readOnly: true })
    ),
    (db) =>
      Effect.sync(() => {
        db.close();
      })
  ).pipe(Effect.map(journal));
