import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { validateRecord } from "../src/agentgraph.ts";

const deskTypes = [
  "sh.mschf.ratking.desk.item",
  "sh.mschf.ratking.desk.answer",
  "sh.mschf.ratking.desk.update",
] as const;

const records = (project: string, itemId: string, text: string) =>
  [
    [
      "sh.mschf.ratking.desk.item",
      {
        asker: { messageId: "message-1", name: "example/desk" },
        assumes: [text],
        audience: "joel-only",
        body: text,
        choices: [
          {
            key: "path",
            label: "Path",
            options: [{ id: "hold", label: "Hold", outcome: text }],
            suggest: "hold",
          },
        ],
        createdAt: "2026-01-01T09:00:00.000Z",
        dueBy: "2026-01-02T09:00:00.000Z",
        guard: { class: "outward", specifics: text },
        itemId,
        kind: "approval",
        project,
        refs: [],
        reversible: { value: false, why: text },
        stakes: "One invented line.",
        title: text,
        urgency: "today",
        why: text,
      },
    ],
    [
      "sh.mschf.ratking.desk.answer",
      {
        inReplyTo: "3m5abcde23456",
        itemId,
        project,
        specificsHash: "a".repeat(64),
        text: "### Q1. Example\nAnswer: Hold (your recommendation)",
        values: { path: "hold" },
      },
    ],
    ["sh.mschf.ratking.desk.update", { itemId, project, state: "resolved" }],
  ] as const;

it.effect.prop(
  "validateRecord accepts desk item, answer and update records",
  [Schema.String, Schema.String, Schema.String],
  ([project, itemId, text]) =>
    Effect.gen(function* accepts() {
      for (const [type, input] of records(project, itemId, text)) {
        expect(yield* validateRecord(type, input)).toEqual({
          $type: type,
          ...input,
        });
      }
    })
);

it.effect.prop(
  "validateRecord refuses a type outside the allowlist and names the desk types",
  [
    Schema.String.check(
      Schema.makeFilter(
        (type) =>
          !type.startsWith("sh.mschf.agentgraph.") &&
          !type.startsWith("sh.mschf.rulegarden.") &&
          !type.startsWith("sh.mschf.ratking.desk.")
      )
    ),
  ],
  ([type]) =>
    Effect.gen(function* refuses() {
      const error = yield* validateRecord(type, { project: "p" }).pipe(
        Effect.flip
      );

      for (const desk of deskTypes) {
        expect(error.reason).toContain(desk);
      }
    })
);
