import { expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { eventCut, joinEvent, windowCuts } from "./events.ts";

it.prop(
  "filer level zero creates, overwrites and renames into place keep the exact nanosecond resume cursor, objects deleted or renamed away are removals, and compactions are neither",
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

    const folder = (level: string, at = epoch) =>
      `/buckets/faux-cells/cells/Mailbox:abc/ltx/e${at}/${level}`;

    const event = (from: string | null, to: string | null) =>
      eventCut(
        JSON.stringify({
          directory: from ?? to,
          eventNotification: {
            newEntry: to === null ? null : entry,
            newParentPath: to ?? "",
            oldEntry: from === null ? null : entry,
          },
          tsNs,
        }).replace(`"${tsNs}"`, tsNs)
      );

    const level = folder("0000");

    const removal = {
      epoch: String(epoch),
      removed: true,
      scope: "Mailbox:abc",
    };

    for (const from of [null, level, "/buckets/faux-cells/tmp"]) {
      const placed = event(from, level);
      expect(placed.removal).toBeUndefined();
      expect(placed).toMatchObject({
        cut: {
          name: entry.name,
          rewrite: from !== null,
          scope: "Mailbox:abc",
          watermark: `${epoch.toString(16).padStart(16, "0")}:0000000000000002`,
        },
        tsNs,
      });
    }

    expect(event(level, null)).toEqual({ removal, tsNs });
    expect(event(level, "/buckets/faux-cells/tmp")).toEqual({ removal, tsNs });
    expect(event(level, folder("0000", epoch + 1))).toMatchObject({
      cut: { epoch: String(epoch + 1), rewrite: true },
      removal,
    });
    expect(event(null, folder("0001"))).toEqual({ tsNs });
  }
);

it.prop(
  "indented and compact filer events both frame whole, and a cut-off event never parses",
  {
    events: Schema.Array(
      Schema.Struct({
        blank: Schema.Boolean,
        indented: Schema.Boolean,
        text: Schema.String,
      })
    ).check(Schema.isMaxLength(20)),
  },
  ({ events }) => {
    const source = events.map(({ text }) => ({
      eventNotification: { newEntry: { extended: { text } }, oldEntry: null },
    }));

    const lines = events.flatMap(({ blank, indented }, index) => [
      ...JSON.stringify(source[index], null, indented ? 2 : 0).split("\n"),
      ...(blank ? [""] : []),
    ]);

    const seen: unknown[] = [];
    let held = "";

    for (const line of [...lines, "{", '  "tsNs": "1"']) {
      const [next, whole] = joinEvent(held, line);
      held = next;

      for (const text of whole) {
        seen.push(JSON.parse(text));
      }
    }

    expect(seen).toEqual(source);
    expect(() => eventCut(held)).toThrow();
  }
);

it.prop(
  "an object at level zero under any scope is either a cut or marks its scope odd, and is never passed over",
  {
    level: Schema.Union([
      Schema.Literals(["e1", "e01", "e18446744073709551616"]),
      Schema.NonEmptyString,
    ]),
    name: Schema.Union([
      Schema.Literals([
        "0000000000000001-0000000000000002.ltx",
        "0000000000000002-0000000000000001.ltx",
      ]),
      Schema.String,
    ]),
    scope: Schema.NonEmptyString,
  },
  ({ level, name, scope }) => {
    const folder = level.replaceAll("/", "_");

    const event = eventCut(
      JSON.stringify({
        directory: `/buckets/faux-cells/cells/${scope}/ltx/${folder}/0000`,
        eventNotification: { newEntry: { name } },
        tsNs: "1800000000000000000",
      })
    );

    const sound =
      folder === "e1" && name === "0000000000000001-0000000000000002.ltx";

    if (/^e[1-9]\d*$/u.test(folder) && folder !== "e1") {
      expect(event.cut?.scope ?? event.odd).toBe(scope);
    } else {
      expect(event.cut?.scope).toBe(sound ? scope : undefined);
      expect(event.odd).toBe(sound ? undefined : scope);
    }
  }
);

it.prop(
  "one window keeps every transaction in order per cell, marks the cells with an odd object and checkpoints through the last event",
  {
    cells: Schema.Array(Schema.Literals(["a", "b", "c"])).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(100)
    ),
    odd: Schema.Array(Schema.Literals(["a", "b", "c"])),
  },
  ({ cells, odd }) => {
    const start = 1_800_000_000_000_000_000n;

    const junk = odd.map((scope) =>
      JSON.stringify({
        directory: `/buckets/faux-cells/cells/Mailbox:${scope}/ltx/e1/0000`,
        eventNotification: { newEntry: { name: "junk" } },
        tsNs: String(start),
      })
    );

    const lines = cells.map((scope, index) => {
      const tx = (index + 1).toString(16).padStart(16, "0");

      return JSON.stringify({
        directory: `/buckets/faux-cells/cells/Mailbox:${scope}/ltx/e1/0000`,
        eventNotification: { newEntry: { name: `${tx}-${tx}.ltx` } },
        tsNs: String(start + BigInt(index)),
      });
    });

    const { groups, tsNs } = windowCuts([...junk, ...lines]);
    expect(tsNs).toBe(String(start + BigInt(cells.length - 1)));
    expect(groups.size).toBe(new Set([...cells, ...odd]).size);

    for (const scope of new Set([...cells, ...odd])) {
      const group = groups.get(`Mailbox:${scope}`);
      expect(group?.odd).toBe(odd.includes(scope));
      expect(
        group?.cuts.flatMap((cut) =>
          cut.removed ? [] : [Number.parseInt(cut.watermark.slice(-16), 16)]
        )
      ).toEqual(
        cells.flatMap((cell, index) => (cell === scope ? [index + 1] : []))
      );
    }
  }
);
