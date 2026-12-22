import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { textDigest } from "@rat-king/alchemy-nest/plan-tools";
import {
  fauxCell,
  maxBytes,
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
      .map((row) => row.name);

    if (JSON.stringify(actual) !== JSON.stringify(expected.toSorted())) {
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

        return [
          name,
          {
            columns,
            removed: base === undefined ? [] : values("prior", "main"),
            rows: values("main", "prior"),
          },
        ];
      })
    );

    const body = JSON.stringify(
      Schema.decodeUnknownSync(Snapshot)({
        binding: cell.binding,
        data,
        name: cell.name,
        previous: base?.watermark ?? null,
        watermark,
      })
    );

    if (new TextEncoder().encode(body).length > maxBytes) {
      throw fault("Oversize snapshot");
    }

    return {
      body,
      head: {
        binding: cell.binding,
        digest: textDigest(body),
        name: cell.name,
        watermark,
      },
      same: Object.values(data).every(
        ({ removed, rows }) => removed.length === 0 && rows.length === 0
      ),
    };
  } finally {
    db.close();
  }
};
