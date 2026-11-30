import { DatabaseSync } from "node:sqlite";

import { Effect, Schema } from "effect";

import { local } from "./t3-wake.ts";
import type { AcceptedWake, wakeCheck } from "./t3-wake.ts";

const Integer = (key: string) =>
  Schema.decodeUnknownSync(Schema.Struct({ [key]: Schema.Int }));

const Attempt = Schema.Struct({
  marker: Schema.NullOr(Schema.String),
  settle: Schema.String,
});

export const journal = (db: DatabaseSync) => {
  const init = local("Could not initialize T3 delivery journal", () => {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS deliveries (
        name TEXT NOT NULL, settle TEXT NOT NULL, attempted INTEGER NOT NULL,
        ids TEXT NOT NULL, checks TEXT NOT NULL, receipt TEXT,
        PRIMARY KEY(name, settle)
      );
      CREATE TABLE IF NOT EXISTS t3_backoffs (
        name TEXT NOT NULL, attempted INTEGER NOT NULL, until_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS t3_backoffs_by_name ON t3_backoffs(name, attempted);
      CREATE TABLE IF NOT EXISTS t3_backoff_streak (
        name TEXT PRIMARY KEY, count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS t3_seen (
        name TEXT NOT NULL, id TEXT NOT NULL, disposition TEXT NOT NULL, PRIMARY KEY(name, id)
      );
      CREATE TABLE IF NOT EXISTS t3_cursor (name TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS t3_notices (name TEXT NOT NULL, notice TEXT NOT NULL, PRIMARY KEY(name, notice));
      CREATE TRIGGER IF NOT EXISTS t3_acceptance_seen AFTER UPDATE OF receipt ON deliveries
      WHEN NEW.receipt IS NOT NULL BEGIN
        INSERT OR IGNORE INTO t3_seen SELECT NEW.name, value, 'accepted' FROM json_each(NEW.ids);
        DELETE FROM t3_backoff_streak WHERE name = NEW.name;
      END;
      INSERT OR IGNORE INTO t3_seen SELECT name, value, 'accepted'
        FROM deliveries, json_each(deliveries.ids) WHERE receipt IS NOT NULL;
    `);
  });

  return {
    backoff: (name: string, settle: string, now: number) =>
      local("Could not record T3 send backoff", () => {
        db.exec("BEGIN IMMEDIATE");

        try {
          const streak = db
            .prepare(
              `INSERT INTO t3_backoff_streak VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET count = count + 1 RETURNING count`
            )
            .get(name);

          const count = Integer("count")(streak).count ?? 1;

          db.prepare("INSERT INTO t3_backoffs VALUES (?, ?, ?)").run(
            name,
            now,
            now + Math.min(900_000, 15_000 * 2 ** (count - 1))
          );
          db.prepare(
            "DELETE FROM deliveries WHERE name = ? AND settle = ? AND receipt IS NULL"
          ).run(name, settle);
          db.prepare("DELETE FROM t3_backoffs WHERE attempted <= ?").run(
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
      marker: string
    ) =>
      local(
        "Could not write T3 attempt",
        () =>
          db
            .prepare(
              "INSERT OR IGNORE INTO deliveries VALUES (?, ?, ?, ?, ?, NULL)"
            )
            .run(
              name,
              checks.settledRun,
              checks.checkedAt,
              JSON.stringify(ids),
              JSON.stringify({ ...checks, marker })
            ).changes === 1
      ),
    checkpoint: (name: string, seq: number) =>
      local("Could not persist T3 reader cursor", () => {
        db.prepare(
          "INSERT INTO t3_cursor VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET seq = MAX(seq, excluded.seq)"
        ).run(name, seq);
      }),
    clear: (name: string, settle: string) =>
      local("Could not clear reviewed T3 attempt", () => {
        db.prepare(
          "DELETE FROM deliveries WHERE name = ? AND settle = ? AND receipt IS NULL"
        ).run(name, settle);
      }),
    cursor: (name: string) =>
      local("Could not read T3 reader cursor", () => {
        const row = db
          .prepare("SELECT seq FROM t3_cursor WHERE name = ?")
          .get(name);

        return row === undefined ? 0 : (Integer("seq")(row).seq ?? 0);
      }),
    finish: (
      name: string,
      settle: string,
      receipt:
        | AcceptedWake
        | {
            readonly runId: string;
            readonly threadId: string;
            readonly delivery: "reconciled";
          }
    ) =>
      local("Could not persist T3 acceptance", () => {
        db.prepare(
          "UPDATE deliveries SET receipt = ? WHERE name = ? AND settle = ? AND receipt IS NULL"
        ).run(JSON.stringify(receipt), name, settle);
      }),
    init,
    noted: (name: string, key: string) =>
      local("Could not write T3 alarm journal", () => {
        db.prepare("INSERT OR IGNORE INTO t3_notices VALUES (?, ?)").run(
          name,
          key
        );
      }),
    notice: (name: string, key: string) =>
      local(
        "Could not read T3 alarm journal",
        () =>
          db
            .prepare("SELECT 1 FROM t3_notices WHERE name = ? AND notice = ?")
            .get(name, key) !== undefined
      ),
    quarantine: (name: string, id: string) =>
      local("Could not quarantine unverified T3 mail", () => {
        db.prepare(
          "INSERT OR IGNORE INTO t3_seen VALUES (?, ?, 'quarantined')"
        ).run(name, id);
      }),
    seen: (name: string, id: string) =>
      local("Could not read T3 mail disposition", () => {
        const row = db
          .prepare("SELECT disposition FROM t3_seen WHERE name = ? AND id = ?")
          .get(name, id);

        return row === undefined
          ? null
          : Schema.decodeUnknownSync(
              Schema.Struct({
                disposition: Schema.Literals(["accepted", "quarantined"]),
              })
            )(row).disposition;
      }),
    state: (name: string, now: number) =>
      local("Could not read T3 delivery journal", () => {
        const uncertain =
          db
            .prepare(
              "SELECT 1 FROM deliveries WHERE name = ? AND receipt IS NULL LIMIT 1"
            )
            .get(name) !== undefined;

        const recent = db
          .prepare(`SELECT
        (SELECT COUNT(*) FROM deliveries WHERE name = ? AND attempted > ?) +
        (SELECT COUNT(*) FROM t3_backoffs WHERE name = ? AND attempted > ?) AS count`)
          .get(name, now - 3_600_000, name, now - 3_600_000);

        const deadline = db
          .prepare(
            "SELECT COALESCE(MAX(until_ms), 0) AS deadline FROM t3_backoffs WHERE name = ?"
          )
          .get(name);

        return {
          deadline: Integer("deadline")(deadline).deadline ?? 0,
          recent: Integer("count")(recent).count ?? 0,
          uncertain,
        };
      }),
    uncertain: (name: string) =>
      local("Could not read unresolved T3 attempt", () => {
        const row = db
          .prepare(
            "SELECT settle, json_extract(checks, '$.marker') AS marker FROM deliveries WHERE name = ? AND receipt IS NULL LIMIT 1"
          )
          .get(name);

        return row === undefined
          ? null
          : Schema.decodeUnknownSync(Attempt)(row);
      }),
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
