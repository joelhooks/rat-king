import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { recovering } from "../src/turn-recovery.ts";

const Kind = Schema.Literals(["refused", "overflow", "length"]);

const endings: Record<
  typeof Kind.Type,
  Pick<AssistantMessage, "errorMessage" | "stopReason">
> = {
  length: { stopReason: "length" },
  overflow: {
    errorMessage: "prompt is too long: 200001 tokens > 200000 maximum",
    stopReason: "error",
  },
  refused: { errorMessage: "overloaded_error", stopReason: "error" },
};

const base = { parentId: null, timestamp: "2030-01-01T00:00:00Z" };

const answer = (id: string, kind: typeof Kind.Type): SessionEntry => ({
  ...base,
  id,
  message: {
    api: "openai-completions",
    content: [],
    model: "fixture",
    provider: "openai",
    role: "assistant",
    timestamp: 1,
    usage: {
      cacheRead: 0,
      cacheWrite: 0,
      cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
      input: 1,
      output: 1,
      totalTokens: 2,
    },
    ...endings[kind],
  },
  type: "message",
});

const edits = {
  dropsEarlier: { replacement: null, targetId: "earlier" },
  dropsFailed: { replacement: null, targetId: "failed" },
  none: undefined,
  rewritesFailed: { replacement: { content: [] }, targetId: "failed" },
};

const Edit = Schema.Literals([
  "dropsEarlier",
  "dropsFailed",
  "none",
  "rewritesFailed",
]);

it.prop(
  "Pi recovered only if it dropped that same failed answer, and compacted after an overflow or a cut-off answer",
  [Kind, Edit, Schema.Boolean],
  ([kind, edit, compacted]) => {
    const change = edits[edit];

    const entries: SessionEntry[] = [
      answer("earlier", "refused"),
      answer("failed", kind),
      ...(change === undefined
        ? []
        : [{ ...base, ...change, id: "edit", type: "context_edit" as const }]),
      ...(compacted
        ? [
            {
              ...base,
              firstKeptEntryId: "failed",
              id: "compaction",
              summary: "earlier work",
              tokensBefore: 1,
              type: "compaction" as const,
            },
          ]
        : []),
    ];

    expect(recovering(entries)).toBe(
      edit === "dropsFailed" && (kind === "refused" || compacted)
    );
  },
  { arbitrary: { runs: 300 } }
);
