import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { Journal } from "../src/agent-journal.ts";
import { Input, Settlement, SubmissionId } from "../src/port.ts";

const index = Schema.Int.check(
  Schema.isBetween({ maximum: 100_000, minimum: 1 })
);

const closed = Schema.Literals(["acked", "replied"]);

const wire = (tag: string, fields: Record<string, Schema.Json>) => ({
  _tag: tag,
  ...fields,
});

const decodeJournal = Schema.decodeUnknownOption(Journal);

const decodeSettlement = Schema.decodeUnknownOption(Settlement);

it.prop(
  "a submission identifier cannot reuse the zero sentinel or a negative cursor",
  [index],
  ([id]) => {
    expect(Schema.is(SubmissionId)(0)).toBe(false);
    expect(Schema.is(SubmissionId)(-id)).toBe(false);
  }
);

it.prop(
  "journal replay cannot round a fractional submission identifier to an existing one",
  [index],
  ([id]) => {
    expect(
      decodeJournal(wire("submitted", { id: id + 0.5, replyId: `reply-${id}` }))
        ._tag
    ).toBe("None");
  }
);

it.prop(
  "a submitted journal entry needs the already allocated reply ID",
  [index],
  ([id]) => {
    expect(decodeJournal(wire("submitted", { id }))._tag).toBe("None");
    expect(
      decodeJournal(wire("submitted", { id, replyId: `reply-${id}` }))._tag
    ).toBe("Some");
  }
);

it.prop(
  "an answered entry needs both the answer and reply routing evidence",
  [index, Schema.Literals(["answer", "replyId"])],
  ([id, required]) => {
    const fields =
      required === "answer"
        ? { replyId: `reply-${id}` }
        : { answer: `answer-${id}` };

    expect(decodeJournal(wire("answered", fields))._tag).toBe("None");
  }
);

it.prop(
  "acknowledged and replied entries do not fabricate a pending reply",
  [closed, index],
  ([phase, id]) => {
    const result = decodeJournal(wire(phase, { replyId: `old-reply-${id}` }));
    expect(result).toMatchObject({ value: wire(phase, {}) });
    expect(result).not.toHaveProperty("value.replyId");
  }
);

it.prop(
  "a sealed entry cannot be restored without a correctly framed envelope",
  [index],
  ([id]) => {
    expect(
      decodeJournal(wire("sealed", { envelope: { messageId: `old-${id}` } }))
        ._tag
    ).toBe("None");
  }
);

it.prop(
  "an unanswered settlement needs a reason, not a fabricated answer",
  [index],
  ([id]) => {
    const refusal = decodeSettlement(
      wire("Unanswered", { answer: `placeholder-${id}`, id })
    );

    expect(refusal._tag).toBe("None");
  }
);

it.prop(
  "a numeric wire cursor cannot be passed as text in a terminal settlement",
  [index, Schema.Literals(["Done", "Unanswered"])],
  ([id, phase]) => {
    expect(
      decodeSettlement(
        wire(phase, { answer: "answer", id: `${id}`, reason: "reason" })
      )._tag
    ).toBe("None");
  }
);

it.prop(
  "content and request IDs are independently required when admitting harness work",
  [index, Schema.Literals(["content", "requestId"])],
  ([id, field]) => {
    expect(
      Schema.is(Input)({
        content: `content-${id}`,
        requestId: `request-${id}`,
        [field]: "",
      })
    ).toBe(false);
  }
);
