import { it } from "@effect/vitest";
import { Reasons, Verdicts } from "@rat-king/ratking-client/attend";
import { DateTime, Schema } from "effect";
import { expect } from "vitest";

import {
  applyDelivery,
  digestLabel,
  digestReason,
  DIGEST_MESSAGE,
  Dispositions,
  expiresDuringHold,
  MAIL_MESSAGE,
  shownCursor,
  shownIds,
  shownPending,
  shownInHistory,
  verdictToHold,
  WAKE_MESSAGE,
} from "../src/pending.ts";
import { shownTurnKeys, TURN_SHOWN_ENTRY } from "../src/wake-record.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 5000, minimum: 1 }));

const ids = Schema.Array(Schema.String).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(12)
);

it.prop(
  "session cursor settles held and acked IDs in full-history order across gaps, appends and replacement",
  [
    Schema.Array(
      Schema.Struct({
        acked: Schema.Boolean,
        arbited: Schema.Boolean,
        gap: Schema.Boolean,
        held: Schema.Boolean,
        id: Schema.String,
        kind: Schema.Literals([
          MAIL_MESSAGE,
          "ratking_record_notice",
          DIGEST_MESSAGE,
          WAKE_MESSAGE,
          "other",
        ]),
        malformed: Schema.Boolean,
        replace: Schema.Boolean,
      })
    ),
  ],
  ([steps]) => {
    const read = shownCursor();
    const held = new Set<string>();
    const awaiting = new Set<string>();
    const entries = [];

    for (const step of steps) {
      if (step.replace) {
        entries.splice(0);
      }

      if (step.acked) {
        awaiting.delete(step.id);
      }

      if (step.held) {
        held.add(step.id);
      }

      if (!step.acked) {
        awaiting.add(step.id);
      }

      const single =
        step.kind === MAIL_MESSAGE || step.kind === "ratking_record_notice";

      const group = [step.id, "duplicate"];

      const visible = single ? [step.id] : group;

      const expected =
        step.gap || step.malformed || step.kind === "other" ? [] : visible;

      const batch = step.arbited
        ? { followUpId: step.id, receipt: { ids: group } }
        : { ids: group };

      const details = single ? { id: step.id } : batch;

      const entry = {
        customType: step.kind,
        details: step.malformed ? null : details,
        type: step.gap ? "message" : "custom_message",
      };

      entries.push({ entry, expected });
      const full = [...new Set(entries.flatMap((row) => row.expected))];
      const index = read(entries.map((row) => row.entry));
      expect([...index]).toEqual(full);
      const settled = full.filter((id) => held.has(id) || awaiting.has(id));
      expect([...shownPending(index, [awaiting, held])]).toEqual(settled);
      expect([...shownPending(new Set(full), [awaiting, held])]).toEqual(
        settled
      );

      for (const id of settled) {
        awaiting.delete(id);
        held.delete(id);
      }
    }
  }
);

const mail = (id: string) => ({ content: id, details: null, id });

it.prop(
  "mail at the hold deadline is expiring, mail one millisecond later is not",
  [n],
  ([now]) => {
    expect(
      expiresDuringHold(
        DateTime.formatIso(DateTime.makeUnsafe(now + 120_000)),
        now
      )
    ).toBe(true);
    expect(
      expiresDuringHold(
        DateTime.formatIso(DateTime.makeUnsafe(now + 120_001)),
        now
      )
    ).toBe(false);
  }
);

it.prop(
  "absence of a deadline never forces immediate presentation",
  [n],
  ([now]) => {
    expect(expiresDuringHold(undefined, now)).toBe(false);
  }
);

it.prop(
  "digest window length does not promote a later verdict to a turn",
  [n],
  ([window]) => {
    expect(
      verdictToHold(
        Verdicts.Later({ reason: Reasons.lever({ facts: ["digest"] }), window })
      )
    ).toEqual(Dispositions.Inject({ hold: "digest" }));
  }
);

it.prop(
  "settlement never invokes the inject callback",
  [Schema.String],
  ([value]) => {
    expect(
      applyDelivery(Dispositions.Settle(), {
        inject: () => `injected:${value}`,
        settle: () => value,
      })
    ).toBe(value);
  }
);

it.prop(
  "the injection adapter forwards the chosen delivery mode unaltered",
  [Schema.Literals(["digest", "followUp", "nextTurn", "steer"])],
  ([hold]) => {
    expect(
      applyDelivery(Dispositions.Inject({ hold }), {
        inject: (mode) => mode,
        settle: () => "settled",
      })
    ).toBe(hold);
  }
);

it.prop("only all-copy digests get copy labeling", [ids], ([values]) => {
  const copies = values.map((id) => ({ ...mail(id), cc: true }));
  expect(digestLabel(digestReason(copies))).toBe("cc digest");
  expect(
    digestLabel(digestReason([...copies, { ...mail("direct"), cc: false }]))
  ).toBe("digest");
});

it.prop(
  "a lever hold is not labeled as sender intent despite quiet facts",
  [ids],
  ([values]) => {
    const held = values.map((id) => ({
      ...mail(id),
      cc: false,
      reason: Reasons.lever({ facts: ["quiet"] }),
    }));

    expect(digestLabel(digestReason(held))).toBe("digest");
  }
);

it.prop(
  "all sender-quiet items have the quiet digest label",
  [ids],
  ([values]) => {
    const quiet = values.map((id) => ({
      ...mail(id),
      cc: false,
      reason: Reasons.intent({ facts: ["quiet"] }),
    }));

    expect(digestLabel(digestReason(quiet))).toBe("quiet digest");
  }
);

it.prop(
  "shown projection trusts the single id field only for direct mail and record notices",
  [Schema.String, Schema.Literals([MAIL_MESSAGE, "ratking_record_notice"])],
  ([id, customType]) => {
    expect(
      shownIds({
        customType,
        details: { id, ids: [`not-${id}`] },
        role: "custom",
      })
    ).toEqual([id]);
  }
);

it.prop(
  "displayed digests preserve the order of their covered ids",
  [ids, Schema.Literals([WAKE_MESSAGE, DIGEST_MESSAGE])],
  ([values, customType]) => {
    expect(
      shownIds({ customType, details: { ids: values }, role: "custom" })
    ).toEqual(values);
  }
);

it.prop(
  "assistant or tool messages cannot contribute shown ids",
  [ids, Schema.Literals(["assistant", "toolResult", "user"])],
  ([values, role]) => {
    expect(
      shownIds({ customType: DIGEST_MESSAGE, details: { ids: values }, role })
    ).toEqual([]);
  }
);

it.prop(
  "arbited digest projection requires a follow-up id before trusting its receipt",
  [ids],
  ([values]) => {
    expect(
      shownIds({
        customType: WAKE_MESSAGE,
        details: { receipt: { ids: values } },
        role: "custom",
      })
    ).toEqual([]);
    expect(
      shownIds({
        customType: WAKE_MESSAGE,
        details: { followUpId: "followup", receipt: { ids: values } },
        role: "custom",
      })
    ).toEqual(values);
  }
);

it.prop(
  "shown history deduplicates ids and ignores non-display entries",
  [ids],
  ([values]) => {
    const shown = {
      customType: DIGEST_MESSAGE,
      details: { ids: values },
      type: "custom_message",
    };

    expect(
      shownInHistory([
        shown,
        { ...shown, details: { ids: ["other"] }, type: "custom" },
        shown,
      ])
    ).toEqual(new Set(values));
  }
);

it.prop(
  "one malformed digest member makes the entire id list ineligible",
  [ids, n],
  ([values, invalid]) => {
    expect(
      shownIds({
        customType: DIGEST_MESSAGE,
        details: { ids: [...values, invalid] },
        role: "custom",
      })
    ).toEqual([]);
  }
);

it.prop(
  "turn history extracts only real turn-marker custom entries, preserving order",
  [ids],
  ([values]) => {
    const entries = values.flatMap((key) => [
      { customType: TURN_SHOWN_ENTRY, data: { key }, type: "custom" },
      { customType: TURN_SHOWN_ENTRY, data: { key }, type: "custom_message" },
    ]);

    expect(shownTurnKeys(entries)).toEqual(values);
  }
);
