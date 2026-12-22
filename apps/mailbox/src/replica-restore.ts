import { Schema } from "effect";

import { fauxCell, Snapshot, tables } from "./replica.ts";
import type { Cell } from "./replica.ts";

const ensureMarker = (ctx: DurableObjectState) => {
  ctx.storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS replica_diverged (id INTEGER PRIMARY KEY)"
  );
};

export const diverge = (ctx: DurableObjectState) => {
  ensureMarker(ctx);
  ctx.storage.sql.exec("INSERT OR IGNORE INTO replica_diverged VALUES(1)");
};

export const standing = (ctx: DurableObjectState) => {
  const { sql } = ctx.storage;

  const present = new Set(
    Array.from(
      sql.exec(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('replica_head','replica_diverged')"
      ),
      (row) => row.name
    )
  );

  const [head] = present.has("replica_head")
    ? sql.exec<{ watermark: string }>(
        "SELECT watermark FROM replica_head WHERE id=1"
      )
    : [];

  return {
    diverged:
      present.has("replica_diverged") &&
      sql.exec("SELECT id FROM replica_diverged").toArray().length !== 0,
    watermark: head?.watermark ?? null,
  };
};

const requiresSeed = (
  snapshot: typeof Snapshot.Type,
  current: { watermark: string } | undefined
) =>
  snapshot.previous !== null ||
  (current !== undefined && current.watermark >= snapshot.watermark);

export const restore = (
  ctx: DurableObjectState,
  binding: typeof Cell.Type.binding,
  body: string,
  digest: string
) => {
  const snapshot = Schema.decodeSync(Schema.fromJsonString(Snapshot))(body);
  const names = tables[binding];

  if (
    snapshot.binding !== binding ||
    snapshot.name !== ctx.id.name ||
    !fauxCell(snapshot) ||
    Object.keys(snapshot.data).length !== names.length
  ) {
    throw new Error("Wrong replica cell");
  }

  const { sql } = ctx.storage;

  return ctx.storage.transactionSync(() => {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS replica_head (id INTEGER PRIMARY KEY, watermark TEXT NOT NULL, digest TEXT NOT NULL)"
    );

    const [current] = sql.exec<{ watermark: string; digest: string }>(
      "SELECT watermark,digest FROM replica_head WHERE id=1"
    );

    ensureMarker(ctx);
    const [dirty] = sql.exec("SELECT id FROM replica_diverged");

    if (dirty !== undefined && requiresSeed(snapshot, current)) {
      throw new Error("Rehearsal requires a fresh seed");
    }

    if (current !== undefined && current.watermark >= snapshot.watermark) {
      if (
        current.watermark === snapshot.watermark &&
        current.digest !== digest
      ) {
        throw new Error("Stale or conflicting replica head");
      }

      return false;
    }

    if (
      snapshot.previous !== null &&
      snapshot.previous !== current?.watermark
    ) {
      throw new Error("Missing replica predecessor");
    }

    for (const name of names) {
      const table = snapshot.data[name];

      const columns = [
        "rowid",
        ...Array.from(
          sql.exec<{ name: string }>(`PRAGMA table_info(${name})`),
          (row) => row.name
        ),
      ];

      if (
        table === undefined ||
        JSON.stringify(columns) !== JSON.stringify(table.columns)
      ) {
        throw new Error("Snapshot schema mismatch");
      }

      const quoted = columns.map(
        (column) => `"${column.replaceAll('"', '""')}"`
      );

      if (snapshot.previous === null) {
        sql.exec(`DELETE FROM ${name}`);
      } else {
        const predicate = quoted
          .map((column) => `${column} IS ?`)
          .join(" AND ");

        for (const row of table.removed) {
          if (
            sql.exec(`DELETE FROM ${name} WHERE ${predicate}`, ...row)
              .rowsWritten !== 1
          ) {
            throw new Error("Divergent replica");
          }
        }
      }

      const insert = `INSERT INTO ${name} (${quoted.join(",")}) VALUES (${columns.map(() => "?").join(",")})`;

      for (const row of table.rows) {
        sql.exec(insert, ...row);
      }
    }

    if (
      binding === "MAILBOX" &&
      sql.exec("SELECT value FROM metadata WHERE key='recipient'").one()
        .value !== snapshot.name
    ) {
      throw new Error("Wrong mailbox recipient");
    }

    sql.exec(
      "INSERT OR REPLACE INTO replica_head VALUES (1,?,?)",
      snapshot.watermark,
      digest
    );

    if (dirty !== undefined) {
      sql.exec("DELETE FROM replica_diverged");
    }

    return true;
  });
};
