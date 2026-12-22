import { Option, Schema } from "effect";

import { fauxCell, omitted, Part, Snapshot, tables } from "./replica.ts";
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

const quoted = (columns: readonly string[]) =>
  columns.map((column) => `"${column.replaceAll('"', '""')}"`);

const fill = (
  sql: SqlStorage,
  name: string,
  columns: readonly string[],
  rows: (typeof Snapshot.Type.data)[string]["rows"]
) => {
  const insert = `INSERT INTO ${name} (${quoted(columns).join(",")}) VALUES (${columns.map(() => "?").join(",")})`;

  for (const row of rows) {
    sql.exec(insert, ...row);
  }
};

const change = (
  sql: SqlStorage,
  name: string,
  snapshot: typeof Snapshot.Type
) => {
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

  if (snapshot.previous === null) {
    sql.exec(`DELETE FROM ${name}`);
  } else {
    const predicate = quoted(columns)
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

  fill(sql, name, columns, table.rows);
};

const load = (
  sql: SqlStorage,
  { data }: typeof Snapshot.Type,
  parts: readonly string[]
) => {
  for (const text of parts) {
    const part = Schema.decodeOption(Part)(text);

    if (
      Option.isNone(part) ||
      Object.keys(part.value).some((name) => data[name] === undefined)
    ) {
      throw new Error("Corrupt part");
    }

    for (const [name, rows] of Object.entries(part.value)) {
      fill(sql, name, data[name]?.columns ?? [], rows);
    }
  }
};

export const restore = (
  ctx: DurableObjectState,
  binding: typeof Cell.Type.binding,
  body: string,
  digest: string,
  parts: readonly string[] = []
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

    if (parts.length !== (snapshot.parts ?? []).length) {
      throw new Error("Missing part");
    }

    for (const name of names) {
      change(sql, name, snapshot);
    }

    if (snapshot.previous === null) {
      for (const name of omitted[binding]) {
        sql.exec(`DELETE FROM ${name}`);
      }
    }

    load(sql, snapshot, parts);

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
