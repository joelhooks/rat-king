import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { shadowReport } from "../src/jev-shadow-report.ts";
import type { ScoreRow, ShadowRowValue } from "../src/jev-shadow.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const now = 1_700_000_000_000;

const score = (
  id: string,
  changes: Partial<Extract<ScoreRow, { skipped: null }>> = {}
): Extract<ScoreRow, { skipped: null }> => ({
  id,
  inputTokens: 12,
  latencyMs: 10,
  model: "jev-latest",
  outputTokens: 3,
  probability: 0.4,
  rule: "Next",
  skipped: null,
  time: now - 1000,
  type: "score",
  verdict: "quiet",
  ...changes,
});

const outcome = (
  id: string,
  time: number,
  value: "acted" | "ack" | "none"
): ShadowRowValue => ({ id, outcome: value, time, type: "outcome" });

it.prop(
  "an ID with repeated observations only counts the first score by observation time",
  [n],
  ([gap]) => {
    const first = score("first", { time: now - gap, verdict: "quiet" });

    const repeat = score("first", {
      inputTokens: 100,
      time: now,
      verdict: "now",
    });

    const report = shadowReport([repeat, first], now).all;
    expect(report.count).toBe(1);
    expect(report.usage.inputTokens).toBe(12);
    expect(report.confusion.byOutcome.none.quiet).toBe(1);
  }
);

it.prop(
  "an earlier outcome wins even when a later duplicate appears first in the journal",
  [n],
  ([gap]) => {
    const initial = score("first", { time: now - gap });

    const result = shadowReport(
      [
        outcome(initial.id, now, "acted"),
        initial,
        outcome(initial.id, now - gap, "ack"),
      ],
      now
    ).all;

    expect(result.confusion.byOutcome.ack.quiet).toBe(1);
    expect(result.wronglySilenced).toEqual([]);
  }
);

it.prop(
  "an outcome before the first score does not count as an observed reaction",
  [n],
  ([gap]) => {
    const initial = score("item");

    const report = shadowReport(
      [outcome(initial.id, initial.time - gap, "acted"), initial],
      now
    ).all;

    expect(report.confusion.byOutcome.none.quiet).toBe(1);
    expect(report.wronglySilenced).toEqual([]);
  }
);

it.prop(
  "a future journal row cannot change metrics for an earlier snapshot",
  [n],
  ([gap]) => {
    const initial = score("item");
    const baseline = shadowReport([initial], now);
    expect(
      shadowReport(
        [
          initial,
          outcome(initial.id, now + gap, "acted"),
          score("future", { time: now + gap }),
        ],
        now
      )
    ).toEqual(baseline);
  }
);

it.prop(
  "a score without a policy rule affects outcomes but not policy agreement",
  [n],
  ([tokens]) => {
    const initial = score("item", {
      inputTokens: tokens,
      rule: null,
      verdict: "later",
    });

    const report = shadowReport(
      [initial, outcome(initial.id, now, "ack")],
      now
    ).all;

    expect(report.agreement).toEqual({
      agreed: 0,
      comparable: 0,
      fraction: null,
    });
    expect(report.confusion.byOutcome.ack.later).toBe(1);
  }
);

it.prop(
  "both delayed policy rules contribute to one later agreement bucket",
  [n],
  ([tokens]) => {
    const report = shadowReport(
      [
        score("later", {
          inputTokens: tokens,
          rule: "Later",
          verdict: "later",
        }),
        score("next", { rule: "Next", verdict: "later" }),
      ],
      now
    ).all;

    expect(report.agreement).toEqual({ agreed: 2, comparable: 2, fraction: 1 });
    expect(report.confusion.byRule.later).toEqual({
      later: 2,
      now: 0,
      quiet: 0,
    });
  }
);

it.prop(
  "skipped scores count toward reason totals but not outcomes or agreement",
  [n, Schema.Literals(["encrypted", "timeout", "no-key"])],
  ([offset, skipped]) => {
    const row: ScoreRow = {
      ...score(`skip-${offset}`),
      inputTokens: null,
      outputTokens: null,
      probability: null,
      skipped,
      verdict: null,
    };

    const report = shadowReport([row, outcome(row.id, now, "acted")], now).all;

    expect(report.count).toBe(1);
    expect(report.scored).toBe(0);
    expect(report.skipped).toEqual({ [skipped]: 1 });
    expect(report.agreement.comparable).toBe(0);
    expect(report.confusion.byOutcome.acted).toEqual({
      later: 0,
      now: 0,
      quiet: 0,
    });
  }
);

it.prop(
  "partial usage contributes its observed token count and one missing-usage row",
  [n, n],
  ([input, output]) => {
    const rows = [
      score("input", { inputTokens: input, outputTokens: null }),
      score("output", { inputTokens: null, outputTokens: output }),
      score("both", { inputTokens: null, outputTokens: null }),
    ];

    expect(shadowReport(rows, now).all.usage).toEqual({
      inputTokens: input,
      missingUsage: 3,
      outputTokens: output,
    });
  }
);
