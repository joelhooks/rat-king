import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { projectLocalNames } from "../src/directory-list.ts";
import { LocalRetirement } from "../src/directory.ts";

it.prop(
  "local retirement partitions inventory without bringing in names absent from the snapshot",
  [Schema.Array(Schema.Boolean).check(Schema.isMaxLength(40))],
  ([hidden]) => {
    const entries = hidden.map((retired, position) => ({
      name: `fixture-${position}`,
      position,
      status: retired ? "live" : "idle",
    }));

    const history = Object.fromEntries([
      ["absent", LocalRetirement.make({ source: "import" })],
      ...entries
        .filter(({ position }) => hidden[position] === true)
        .map(
          ({ name }) =>
            [name, LocalRetirement.make({ source: "retire" })] as const
        ),
    ]);

    const active = entries.filter(({ position }) => hidden[position] === false);

    const retired = entries
      .filter(({ position }) => hidden[position] === true)
      .map((entry) => ({ ...entry, status: "retired" }));

    expect(projectLocalNames(entries, history, "active")).toEqual(active);
    expect(projectLocalNames(entries, history, "retired")).toEqual(retired);
    expect(projectLocalNames(entries, history, "all")).toEqual(
      [...active, ...retired].toSorted((a, b) => a.position - b.position)
    );
  }
);
