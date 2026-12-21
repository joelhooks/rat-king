import { expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { eventCut, windowCuts } from "./events.ts";

it.prop(
  "filer level zero creates keep the exact nanosecond resume cursor; GC, renames and compactions do not replay",
  {
    epoch: Schema.Int.check(
      Schema.isBetween({ maximum: 1_000_000, minimum: 1 })
    ),
    suffix: Schema.Int.check(
      Schema.isBetween({ maximum: 999_999, minimum: 1 })
    ),
  },
  ({ epoch, suffix }) => {
    const tsNs = `1800000000000${String(suffix).padStart(6, "0")}`;

    const entry = {
      isDirectory: false,
      name: "0000000000000002-0000000000000002.ltx",
    };

    const event = (level: string, create: boolean, remove: boolean) =>
      eventCut(
        JSON.stringify({
          directory: `/buckets/faux-cells/cells/Mailbox:abc/ltx/e${epoch}/${level}`,
          eventNotification: {
            newEntry: create ? entry : null,
            oldEntry: remove ? entry : null,
          },
          tsNs,
        }).replace(`"${tsNs}"`, tsNs)
      );

    expect(event("0000", true, false)).toMatchObject({
      cut: {
        name: entry.name,
        scope: "Mailbox:abc",
        watermark: `${epoch.toString(16).padStart(16, "0")}:0000000000000002`,
      },
      tsNs,
    });
    expect(event("0000", false, true)).toEqual({ tsNs });
    expect(event("0000", true, true)).toEqual({ tsNs });
    expect(event("0001", true, false)).toEqual({ tsNs });
  }
);

it.prop(
  "one window keeps every transaction in order per cell and checkpoints through the last event",
  {
    cells: Schema.Array(Schema.Literals(["a", "b", "c"])).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(100)
    ),
  },
  ({ cells }) => {
    const start = 1_800_000_000_000_000_000n;

    const lines = cells.map((scope, index) => {
      const tx = (index + 1).toString(16).padStart(16, "0");

      return JSON.stringify({
        directory: `/buckets/faux-cells/cells/Mailbox:${scope}/ltx/e1/0000`,
        eventNotification: { newEntry: { name: `${tx}-${tx}.ltx` } },
        tsNs: String(start + BigInt(index)),
      });
    });

    const { groups, tsNs } = windowCuts(lines);
    expect(tsNs).toBe(String(start + BigInt(cells.length - 1)));
    expect(groups.size).toBe(new Set(cells).size);

    for (const scope of new Set(cells)) {
      expect(
        groups
          .get(`Mailbox:${scope}`)
          ?.cuts.map((cut) => Number.parseInt(cut.watermark.slice(-16), 16))
      ).toEqual(
        cells.flatMap((cell, index) => (cell === scope ? [index + 1] : []))
      );
    }
  }
);
