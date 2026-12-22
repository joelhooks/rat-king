import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { textDigest } from "@rat-king/alchemy-nest/plan-tools";
import {
  fauxCell,
  fauxDid,
  maxBytes,
  maxParts,
  omitted,
  optional,
  Snapshot,
  tables,
} from "@rat-king/mailbox/replica";
import type { Cell } from "@rat-king/mailbox/replica";
import { Schema } from "effect";

import { fault } from "./holds.ts";

const sealed = (file: string) => {
  const url = pathToFileURL(file);
  url.searchParams.set("immutable", "1");
  url.searchParams.set("mode", "ro");

  return url.href;
};

const size = (text: string) => new TextEncoder().encode(text).length;

type Data = typeof Snapshot.Type.data;

const reserve = 1024;

const split = (data: Data) => {
  const parts: Record<string, Data[string]["rows"][number][]>[] = [];
  let left = 0;

  for (const [name, { rows }] of Object.entries(data)) {
    for (const row of rows) {
      const bytes = size(JSON.stringify(row)) + 1;

      if (bytes > left) {
        parts.push({});
        left = maxBytes - reserve;
      }

      const part = parts.at(-1);

      if (part === undefined || bytes > left || parts.length > maxParts) {
        throw fault("Oversize snapshot");
      }

      (part[name] ??= []).push(row);
      left -= bytes;
    }
  }

  return parts.map((part) => {
    const body = JSON.stringify(part);

    return { body, digest: textDigest(body) };
  });
};

const pack = (snapshot: typeof Snapshot.Type) => {
  const body = JSON.stringify(snapshot);

  if (size(body) <= maxBytes) {
    return { body, parts: [] };
  }

  if (snapshot.binding !== "ISSUER" || snapshot.previous !== null) {
    throw fault("Oversize snapshot");
  }

  const parts = split(snapshot.data);

  return {
    body: JSON.stringify({
      ...snapshot,
      data: Object.fromEntries(
        Object.entries(snapshot.data).map(([name, table]) => [
          name,
          { ...table, rows: [] },
        ])
      ),
      parts: parts.map(({ digest }) => digest),
    }),
    parts,
  };
};

export const exportCell = (
  cell: typeof Cell.Type,
  watermark: string,
  file: string,
  base?: { readonly file: string; readonly watermark: string }
) => {
  if (!fauxCell(cell)) {
    throw fault("Faux cells only");
  }

  const db = new DatabaseSync(sealed(file), {
    allowExtension: false,
    readOnly: true,
  });

  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    const [check] = db.prepare("PRAGMA quick_check").all();

    if (check?.quick_check !== "ok") {
      throw fault("Invalid SQLite");
    }

    if (base !== undefined) {
      db.prepare("ATTACH DATABASE ? AS prior").run(sealed(base.file));
    }

    const expected = tables[cell.binding];

    const actual = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT IN ('_litestream_seq','_litestream_lock') ORDER BY name"
      )
      .all()
      .map((row) => String(row.name))
      .filter((name) => !optional[cell.binding].includes(name));

    if (
      JSON.stringify(actual) !==
      JSON.stringify([...expected, ...omitted[cell.binding]].toSorted())
    ) {
      throw fault("Unexpected tables");
    }

    const sequenced =
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'")
        .get() === undefined
        ? []
        : db.prepare("SELECT name,seq FROM sqlite_sequence").all();

    const data = Object.fromEntries(
      expected.map((name) => {
        const info = db.prepare(`PRAGMA table_info(${name})`).all();

        if (!info.some((row) => Number(row.pk) > 0)) {
          throw fault("Unkeyed replica table");
        }

        const issued = sequenced.find((row) => row.name === name);

        const highest = db.prepare(`SELECT max(rowid) AS n FROM ${name}`).get();

        if (Number(issued?.seq ?? 0) > Number(highest?.n ?? 0)) {
          throw fault("Unrepresented sequence high water");
        }

        const columns = ["rowid", ...info.map((row) => row.name)];

        const order = columns.map((_, index) => index + 1).join(",");

        const values = (source: "main" | "prior", other: "main" | "prior") =>
          db
            .prepare(
              base === undefined
                ? `SELECT rowid AS rowid,* FROM ${name} ORDER BY 1`
                : `SELECT rowid AS rowid,* FROM ${source}.${name} EXCEPT SELECT rowid AS rowid,* FROM ${other}.${name} ORDER BY ${order}`
            )
            .all()
            .map((row) => columns.map((column) => row[String(column)]));

        const removed = base === undefined ? [] : values("prior", "main");
        const rows = values("main", "prior");
        const did = columns.indexOf("did");

        if (
          cell.binding === "ISSUER" &&
          did !== -1 &&
          [...removed, ...rows].some((row) => !fauxDid(String(row[did])))
        ) {
          throw fault("Faux cells only");
        }

        return [name, { columns, removed, rows }];
      })
    );

    const { body, parts } = pack(
      Schema.decodeUnknownSync(Snapshot)({
        binding: cell.binding,
        data,
        name: cell.name,
        previous: base?.watermark ?? null,
        watermark,
      })
    );

    return {
      body,
      head: {
        binding: cell.binding,
        digest: textDigest(body),
        name: cell.name,
        watermark,
      },
      parts,
      same: Object.values(data).every(
        ({ removed, rows }) => removed.length === 0 && rows.length === 0
      ),
    };
  } finally {
    db.close();
  }
};
