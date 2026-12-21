import { expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { eventCut } from "./events.ts";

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
