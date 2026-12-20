import { it } from "@effect/vitest";
import { Reasons } from "@rat-king/ratking-client/attend";
import { Schema } from "effect";
import { expect } from "vitest";

import { inbox } from "../src/pending.ts";
import type { FlushDelivery, PendingMail } from "../src/pending.ts";

const Hold = Schema.Literals(["rule", "cc", "ruleless"]);

const reasonFor = (hold: typeof Hold.Type) => {
  if (hold === "rule") {
    return Reasons.lever({ facts: ["digest"], rule: "desk-batch" });
  }

  return hold === "cc"
    ? Reasons.intent({ facts: ["cc", "digest"] })
    : Reasons.lever({ facts: ["digest"] });
};

it.prop(
  "a digest rule's window flushes every held message in one wake; cc digests and ruleless holds flush without waking",
  [
    Hold,
    Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 2 })),
    Schema.Int.check(Schema.isBetween({ maximum: 30, minimum: 1 })),
    Schema.Array(
      Schema.Int.check(Schema.isBetween({ maximum: 90 * 60_000, minimum: 0 }))
    ),
  ],
  ([hold, count, minutes, extraTicks]) => {
    const window = minutes * 60_000;

    const flushes: { ids: string[]; delivery: FlushDelivery | undefined }[] =
      [];

    const box = inbox({
      digest: (mails, _variant, delivery) => {
        flushes.push({ delivery, ids: mails.map((mail) => mail.id) });
      },
      show: () => {
        throw new Error("held digest mail must not show on take");
      },
    });

    box.tick(0);

    const ids = Array.from(
      { length: count },
      (_, index) => `m${String(index)}`
    );

    for (const id of ids) {
      const mail: PendingMail = {
        cc: hold === "cc",
        content: id,
        details: {},
        digestMinutes: minutes,
        id,
        notBefore: window,
        reason: reasonFor(hold),
      };

      box.take(mail, "digest");
    }

    for (const at of [...extraTicks, window, window + 60_000].toSorted(
      (a, b) => a - b
    )) {
      box.tick(at);
    }

    const wakes = flushes.filter(
      (flush) => flush.delivery?.triggerTurn === true
    );

    expect(flushes.flatMap((flush) => flush.ids).toSorted()).toEqual(
      ids.toSorted()
    );

    if (hold === "rule") {
      expect(flushes).toHaveLength(1);
      expect(wakes).toHaveLength(1);
    } else {
      expect(wakes).toHaveLength(0);
    }
  }
);
