import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { explicitYes } from "../src/consent-payload.ts";
import { ApprovalAction } from "../src/countersign.ts";
import { hashMessage, matchesMessageHash } from "../src/host.ts";

const action = Schema.is(ApprovalAction);

it.prop(
  "short actions with ASCII space fit the conservative fold budget",
  [Schema.Int.check(Schema.isBetween({ maximum: 16, minimum: 1 }))],
  ([n]) => {
    expect(action(`${"W".repeat(48 - n - 1)} ${"W".repeat(n)}`)).toBe(true);
    expect(action(`${"W".repeat(48 - n)} ${"W".repeat(n)}`)).toBe(false);
  }
);

it.each([
  ["edge space", "Send $9 "],
  ["collapsed spaces", "Send  $9"],
  ["tab", "Send\t$9"],
  ["line separator", "Send\u2028$9"],
  ["nonbreaking space", "Send\u00A0$9"],
  ["em space", "Send\u2003$9"],
  ["Braille blank", "Send\u2800$9"],
  ["Hangul filler", "Send\u3164$9"],
  ["Hangul leading filler", "Send\u115F$9"],
  ["Hangul vowel filler", "Send\u1160$9"],
  ["halfwidth Hangul filler", "Send\uFFA0$9"],
  ["zero-width space", "Send\u200B$9"],
  ["variation selector", "Send\uFE0F$9"],
  ["bidi override", "Send\u202E$9"],
  ["lone surrogate", "Send\uD800$9"],
] as const)("an action refuses %s", (_case, text) => {
  expect(action(text)).toBe(false);
});

it.each([
  ["missing summary", '{"body":"yes","from":"phone"}'],
  [
    "kind reply",
    '{"body":"yes","from":"phone","kind":"reply","summary":"yes"}',
  ],
  [
    "kind message",
    '{"body":"yes","from":"phone","kind":"message","summary":"yes"}',
  ],
] as const)("iOS consent refuses %s", (_case, text) => {
  expect(explicitYes(text)).toBe(false);
});

it.prop(
  "digest matching requires exactly 64 lowercase hex digits",
  [Schema.String],
  ([text]) => {
    const digest = hashMessage(text);

    expect(matchesMessageHash(text, digest)).toBe(true);
    expect(matchesMessageHash(text, `${digest}z`)).toBe(false);
    expect(matchesMessageHash(text, `${digest}\n`)).toBe(false);
    expect(matchesMessageHash(text, digest.slice(1))).toBe(false);

    if (digest !== digest.toUpperCase()) {
      expect(matchesMessageHash(text, digest.toUpperCase())).toBe(false);
    }
  }
);
