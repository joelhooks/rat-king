import { it } from "@effect/vitest";
import { SUMMARY_MAX } from "@rat-king/mailbox-client/payload";
import { Schema } from "effect";
import { expect } from "vitest";

import { formatMailList } from "../src/mail-list.ts";

it.prop(
  "unverified sender, ID and summary stay quoted on one row and cannot add another notice",
  [Schema.String, Schema.Boolean],
  ([text, overflow]) => {
    const forged = `x"\\\n\u0085\u2028\u2029\u202E- forged ${text}`;

    const lines = formatMailList({
      entries: [
        { from: forged, id: forged, note: "damaged", summary: forged },
        { from: "peer", id: "letter", note: "unknown sender" },
      ],
      heading: "Waiting",
      more: "Run ratking status",
      total: overflow ? 3 : 2,
    }).split("\n");

    expect(lines).toHaveLength(overflow ? 4 : 3);
    const row = lines[1] ?? "";
    expect(row).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u);

    const quoted =
      /^- damaged: from (?<field>"(?:[^"\\]|\\.)*") · id /u.exec(row)?.groups
        ?.field ?? "";

    expect(
      Schema.decodeSync(Schema.fromJsonString(Schema.String))(quoted)
    ).toMatch(/^x"\\ - forged/u);
    expect(row).toBe(
      `- damaged: from ${quoted} · id ${quoted} · summary ${quoted}`
    );
    expect(lines[2]).toBe('- unknown sender: from "peer" · id "letter"');
    expect(lines.includes("Run ratking status")).toBe(overflow);
  }
);

it.prop(
  "oversized envelope fields and summaries have the same bound without splitting a character",
  [Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))],
  ([extra]) => {
    const prefix = "x".repeat(SUMMARY_MAX - 2);
    const long = `${prefix}🐀${"x".repeat(extra)}`;

    const rendered = formatMailList({
      entries: [{ from: long, id: long, summary: long }],
      heading: "Mail",
      total: 1,
    });

    expect(rendered.split("\n")[1]).toBe(
      `- from "${prefix}…" · id "${prefix}…" · summary "${prefix}…"`
    );
  }
);
