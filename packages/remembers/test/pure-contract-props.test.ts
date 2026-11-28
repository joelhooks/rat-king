import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import {
  CiteRef,
  Defect,
  DefectSignature,
  Delivery,
  MemoryRecord,
  safePrivacy,
  SliceKey,
  VersionVector,
} from "../src/contract.ts";
import { redact, safeEvidenceQuote } from "../src/pipeline.ts";

const int = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const serial = int(1, 10_000);

const glyph = Schema.Literals(["🪿", "🐀", "ø", "a"]);

const cite = (start: number, end: number) => ({
  chunk_id: "fixture",
  end,
  sha256: "a".repeat(64),
  start,
});

const claim = {
  concepts: ["proof"],
  defect: null,
  kind: "fact",
  privacy: "public",
  project: "demo",
  recheck: "commit",
  sentence: "An observable fact.",
  type: "fact",
} as const;

const record = (n: number) => ({
  cites: [cite(0, n)],
  claim,
  id: `memory-${n}`,
  invalid_at: null,
  reobserved: [{ at: 0, conversation: "demo" }],
  stability_days: 1,
  subject: { demo: n },
  uses: [],
  valid_from: 0,
});

it.prop(
  "a cite may span exactly 280 points but not 281",
  [serial],
  ([start]) => {
    expect(Schema.is(CiteRef)(cite(start, start + 280))).toBe(true);
    expect(Schema.is(CiteRef)(cite(start, start + 281))).toBe(false);
  }
);

it.prop("a cite cannot be empty or run backwards", [serial], ([start]) => {
  expect(Schema.is(CiteRef)(cite(start, start))).toBe(false);
  expect(Schema.is(CiteRef)(cite(start, start - 1))).toBe(false);
});

it.prop(
  "a cite rejects non-hex evidence digests even at the correct length",
  [int(0, 63)],
  ([index]) => {
    expect(
      Schema.is(CiteRef)({
        ...cite(0, 1),
        sha256: `${"a".repeat(index)}z${"a".repeat(63 - index)}`,
      })
    ).toBe(false);
  }
);

it.prop(
  "defect signatures count Unicode points rather than UTF-16 units",
  [glyph, int(8, 23)],
  ([char, count]) => {
    expect(Schema.is(DefectSignature)(char.repeat(count))).toBe(true);
  }
);

it.prop(
  "a defect signature shorter than eight points is too broad",
  [glyph, int(1, 7)],
  ([char, count]) => {
    expect(Schema.is(DefectSignature)(char.repeat(count))).toBe(false);
  }
);

it.prop(
  "evidence quote admission stops before the 24-point transcript span",
  [glyph],
  ([char]) => {
    expect(safeEvidenceQuote(char.repeat(23))).toBe(true);
    expect(safeEvidenceQuote(char.repeat(24))).toBe(false);
  }
);

it.prop(
  "a short quote that would need redaction cannot be returned as evidence",
  [int(1, 254)],
  ([end]) => {
    expect(safeEvidenceQuote(`peer 192.0.2.${end}`)).toBe(false);
  }
);

it.prop(
  "redaction replaces distinct synthetic addresses without discarding nearby words",
  [int(1, 254), int(1, 254)],
  ([a, b]) => {
    expect(redact(`from 192.0.2.${a} to 198.51.100.${b}`)).toBe(
      "from [ip] to [ip]"
    );
  }
);

it.prop(
  "explicitly forbidden privacy lanes never become memory candidates",
  [Schema.Literals(["secret", "customer", "personal"])],
  ([privacy]) => {
    expect(safePrivacy({ ...claim, privacy })).toBe(false);
  }
);

it.prop(
  "allowed privacy lanes retain eligibility without being relabeled public",
  [Schema.Literals(["public", "private", "sensitive"])],
  ([privacy]) => {
    expect(safePrivacy({ ...claim, privacy })).toBe(true);
  }
);

it.prop(
  "one negative component invalidates an otherwise valid version vector",
  [serial, serial],
  ([good, bad]) => {
    expect(Schema.is(VersionVector)({ current: good, retired: -bad })).toBe(
      false
    );
  }
);

it.prop(
  "a defect payload cannot self-assign a severity outside the three review levels",
  [serial],
  ([n]) => {
    expect(
      Schema.is(Defect)({
        component: "demo",
        id: `defect-${n}`,
        impact: n + 3,
        owner: "owner",
        signature: { literal: "Test defect", role: null },
      })
    ).toBe(false);
  }
);

it.prop(
  "a retained memory requires observation history, not merely a valid cite",
  [int(1, 280)],
  ([n]) => {
    const memory = record(n);
    expect(Schema.is(MemoryRecord)(memory)).toBe(true);
    expect(Schema.is(MemoryRecord)({ ...memory, reobserved: [] })).toBe(false);
  }
);

it.prop(
  "slice endpoints cannot be omitted, even for one-chunk conversations",
  [serial, Schema.Literals(["first_chunk", "last_chunk"])],
  ([n, key]) => {
    expect(
      Schema.is(SliceKey)({
        conversation: `conv-${n}`,
        first_chunk: "same",
        last_chunk: "same",
        [key]: "",
      })
    ).toBe(false);
  }
);

it.prop(
  "a delivery fence refuses a negative epoch or visit rather than wrapping it",
  [serial, Schema.Literals(["epoch", "visit"])],
  ([n, key]) => {
    expect(
      Schema.is(Delivery)({
        epoch: n,
        key: "slice",
        runId: `run-${n}`,
        visit: n,
        [key]: -n,
      })
    ).toBe(false);
  }
);
