import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { backupNotice } from "../src/queued.ts";

const pause = "The nightly backup may have paused mail.";

const failure = "Mailbox connection failed";

it.prop(
  "display advice follows the UTC boundaries and the Pacific offset on the day of the failure",
  [Schema.Int.check(Schema.isBetween({ maximum: 28, minimum: 1 }))],
  ([day]) => {
    for (const [month, cutoff] of [
      [0, "4:30 AM PT"],
      [6, "5:30 AM PT"],
    ] as const) {
      const start = Date.UTC(2026, month, day, 10, 30);
      const end = Date.UTC(2026, month, day, 12, 30);

      for (const now of [start, end - 1]) {
        expect(
          backupNotice("Read", `Mailbox unreachable: ${failure}`, now)
        ).toEqual([
          `${pause} If it still fails after ${cutoff}, treat it as an outage.`,
        ]);
        expect(backupNotice("NotAttempted", failure, now)).toEqual([
          `${pause} Nothing was sent. The pause usually lasts under 5 minutes. Try again shortly.`,
        ]);
        expect(backupNotice("Uncertain", failure, now)).toEqual([
          `${pause} It may have landed; check before resending.`,
        ]);
        expect(backupNotice("Queued", "caller deadline", now)).toEqual([pause]);
        expect(backupNotice("NotAttempted", "No recipient", now)).toEqual([]);
        expect(backupNotice("Rejected", failure, now)).toEqual([]);
      }

      for (const now of [start - 1, end]) {
        expect(backupNotice("Read", failure, now)).toEqual([]);
        expect(backupNotice("Queued", failure, now)).toEqual([]);
      }
    }
  }
);
