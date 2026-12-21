import { DatabaseSync } from "node:sqlite";

import { Schema } from "effect";

import {
  fauxCell,
  maxBytes,
  Snapshot,
  tables,
} from "../../apps/mailbox/src/replica.ts";
import type { Cell } from "../../apps/mailbox/src/replica.ts";
import { textDigest } from "../../packages/alchemy-nest/src/files.ts";

export const exportCell = (
  cell: typeof Cell.Type,
  watermark: string,
  file: string,
  base?: { readonly file: string; readonly watermark: string }
) => {
  if (!fauxCell(cell)) {
    throw new Error("Faux cells only");
  }

  const db = new DatabaseSync(file, { allowExtension: false, readOnly: true });

  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    const [check] = db.prepare("PRAGMA quick_check").all();

    if (check?.quick_check !== "ok") {
      throw new Error("Invalid SQLite");
    }

    if (base !== undefined) {
      db.prepare("ATTACH DATABASE ? AS prior").run(base.file);
    }

    const expected = tables[cell.binding];

    const actual = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name"
      )
      .all()
      .map((row) => row.name);

    if (JSON.stringify(actual) !== JSON.stringify(expected.toSorted())) {
      throw new Error("Unexpected tables");
    }

    const data = Object.fromEntries(
      expected.map((name) => {
        const info = db.prepare(`PRAGMA table_info(${name})`).all();

        if (!info.some((row) => Number(row.pk) > 0)) {
          throw new Error("Unkeyed replica table");
        }

        if (name === "traffic" || name === "peer_lookup_slots") {
          const key = name === "traffic" ? "seq" : "reservation_id";

          const issued = db
            .prepare("SELECT seq FROM sqlite_sequence WHERE name=?")
            .get(name);

          const highest = db
            .prepare(`SELECT max(${key}) AS n FROM ${name}`)
            .get();

          if (Number(issued?.seq ?? 0) > Number(highest?.n ?? 0)) {
            throw new Error("Unrepresented sequence high water");
          }
        }

        const columns = info.map((row) => row.name);

        const order = columns.map((_, index) => index + 1).join(",");

        const values = (source: "main" | "prior", other: "main" | "prior") =>
          db
            .prepare(
              base === undefined
                ? `SELECT * FROM ${name} ORDER BY rowid`
                : `SELECT * FROM ${source}.${name} EXCEPT SELECT * FROM ${other}.${name} ORDER BY ${order}`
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
      throw new Error("Oversize snapshot");
    }

    return {
      body,
      head: {
        binding: cell.binding,
        digest: textDigest(body),
        name: cell.name,
        watermark,
      },
    };
  } finally {
    db.close();
  }
};
