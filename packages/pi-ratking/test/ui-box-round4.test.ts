import { visibleWidth } from "@earendil-works/pi-tui";
import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { Box, frame } from "../src/ui/box.ts";
import type { Paint } from "../src/ui/text.ts";

const cells = Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 16 }));

const small = Schema.Int.check(Schema.isBetween({ maximum: 15, minimum: 1 }));

const amount = Schema.Int.check(Schema.isBetween({ maximum: 50, minimum: 1 }));

const theme: Paint = { bold: (value) => value, fg: (_, value) => value };

const columns = (width: number) => frame(theme, width, "accent");

it.prop(
  "wide and combining characters never change a frame row's column count",
  [cells, amount, Schema.Literals(["界", "👩‍💻", "é"])],
  ([width, repeats, unit]) => {
    expect(visibleWidth(columns(width).row(unit.repeat(repeats)))).toBe(width);
  }
);

it.prop(
  "frame rows reserve one column of padding on each side of their content",
  [cells],
  ([width]) => {
    expect(columns(width).row("x")).toBe(`│ x${" ".repeat(width - 5)} │`);
  }
);

it.prop(
  "the separator joins both walls of a framed box",
  [cells],
  ([width]) => {
    expect(columns(width).rule()).toBe(`├${"─".repeat(width - 2)}┤`);
  }
);

it.prop(
  "an overwide title is shortened without breaking the top border",
  [cells, amount],
  ([width, extra]) => {
    const top = columns(width).top("界".repeat(width + extra));
    expect(visibleWidth(top)).toBe(width);
    expect(top).toMatch(/^╭.*….*╮$/u);
  }
);

it.prop(
  "the tag is dropped before it can squeeze the header out of a frame",
  [cells, amount],
  ([width, extra]) => {
    const box = columns(width);
    expect(box.top("header", "x".repeat(width + extra))).toBe(
      box.top("header")
    );
  }
);

it.prop(
  "a short tag remains visible when both labels fit",
  [Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 24 })), amount],
  ([width, n]) => {
    const top = columns(width).top(`h${n}`, `t${n}`);
    expect(visibleWidth(top)).toBe(width);
    expect(top).toContain(` t${n} `);
  }
);

it.prop(
  "narrow layouts present header, body, tail, and footer in order with no frame chrome",
  [small],
  ([width]) => {
    expect(
      Box({
        body: ["b"],
        border: "accent",
        footer: "f",
        header: "h",
        tag: "t",
        tail: ["x"],
        theme,
        width,
      })
    ).toEqual(["h", "b", "x", "f"]);
  }
);

it.prop("a nonpositive width omits the box altogether", [amount], ([n]) => {
  expect(
    Box({
      body: ["content"],
      border: "accent",
      header: "header",
      theme,
      width: 1 - n,
    })
  ).toEqual([]);
});

it.prop(
  "an explicit framed tail is separated from the main body and precedes the footer",
  [cells, amount],
  ([width, n]) => {
    const box = Box({
      body: [`b${n}`],
      border: "accent",
      footer: `f${n}`,
      header: "header",
      tail: [`t${n}`],
      theme,
      width,
    });

    expect(box).toHaveLength(5);
    expect(box[1]).toContain(`b${n}`);
    expect(box[2]).toMatch(/^├─+┤$/u);
    expect(box[3]).toContain(`t${n}`);
    expect(box[4]).toContain(`f${n}`);
  }
);
