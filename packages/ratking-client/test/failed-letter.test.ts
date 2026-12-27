import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { failureNotice, failureSummary } from "../src/outbox-view.ts";

const Piece = Schema.Literals([
  "invoice",
  "is late",
  "Grüße 🐀",
  "\u202E",
  "\u2066",
  "\u200F",
  "\u0007",
  "\u001B[31m",
  "\u009B",
  "\r\n",
  '"',
]);

const Hostile = Schema.Array(Piece).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(8)
);

const Plain = Schema.Array(
  Schema.Literals(["invoice", "is late", "Grüße 🐀", '"quoted"'])
).check(Schema.isMinLength(1), Schema.isMaxLength(4));

const failed = (summary: string) => ({
  code: "Rejected" as const,
  failedAt: 2,
  from: "me",
  messageId: "3m7x2ka4xv22a",
  queuedAt: 1,
  reason: "refused",
  recipientDid: "did:web:peer.example",
  summary,
  to: "peer",
});

it.effect.prop(
  "a failed letter's notice shows its summary in quotes, without control characters or characters that turn the reading direction",
  [Arbitrary.schema(Hostile), Arbitrary.schema(Plain)],
  ([hostile, plain]) =>
    Effect.sync(() => {
      for (const show of [failureNotice, failureSummary]) {
        expect(show(failed(hostile.join(" ")))).not.toMatch(
          /[\p{Bidi_Control}\p{Cc}]/u
        );
        expect(show(failed(plain.join(" ")))).toContain(
          `(${JSON.stringify(plain.join(" "))})`
        );
      }
    })
);
