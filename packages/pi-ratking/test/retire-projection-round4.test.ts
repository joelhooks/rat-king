import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import {
  againOutcome,
  noNameOutcome,
  refusedLine,
  retiredLine,
} from "../src/retire.ts";

const count = Schema.Int.check(Schema.isBetween({ maximum: 500, minimum: 1 }));

const blank = Schema.Literals([" ", "\t", "\r\n", "\n\t "]);

const control = Schema.Literals(["\u0000", "\u007F", "\u0085", "\r\n", "\t"]);

const prior = (n: number) => ({
  aliases: [`fixture/alias-${n}`],
  left: `${n} letters left unread: ${n} from fixture/writer.`,
  name: `fixture/old-${n}`,
  successor: `fixture/new-${n}`,
});

it.prop(
  "repeating the retirement to its canonical successor returns the original receipt",
  [count, blank],
  ([n, padding]) => {
    const receipt = prior(n);
    expect(
      againOutcome(`${padding}${receipt.successor}${padding}`, receipt)
    ).toEqual({
      line: `ratking retired ${receipt.name} -> ${receipt.successor} | ${receipt.left}`,
      retired: receipt,
    });
  }
);

it.prop(
  "a documented successor alias repeats the original retirement without renaming it",
  [count, blank],
  ([n, padding]) => {
    const receipt = prior(n);
    expect(againOutcome(`${padding}fixture/alias-${n}`, receipt)).toEqual({
      line: `ratking retired ${receipt.name} -> ${receipt.successor} | ${receipt.left}`,
      retired: receipt,
    });
  }
);

it.prop(
  "a different well-formed successor never overwrites a prior retirement",
  [count, count],
  ([n, other]) => {
    const receipt = prior(n);
    const outcome = againOutcome(`fixture/new-${n + other}`, receipt);
    expect(outcome.retired).toBeUndefined();
    expect(outcome.line).toContain(
      `${receipt.name} already retired to ${receipt.successor}`
    );
  }
);

it.prop(
  "a blank repeat is distinguished from an unknown successor",
  [count, blank, count],
  ([n, padding, repeats]) => {
    const outcome = againOutcome(padding.repeat(repeats), prior(n));
    expect(outcome.line).toContain("successor missing");
    expect(outcome.retired).toBeUndefined();
  }
);

it.prop(
  "an invalid address is refused as syntax, not as a conflicting valid successor",
  [count, blank],
  ([n, padding]) => {
    const result = againOutcome(`fixture${padding}invalid-${n}`, prior(n));
    expect(result.retired).toBeUndefined();
    expect(result.line).toContain("is not a Rat King name");
  }
);

it.prop(
  "the retired projection collapses embedded controls to one safe separator",
  [count, control],
  ([n, delimiter]) => {
    const gap = delimiter.repeat(n);

    expect(
      retiredLine(`source${gap}name`, "destination", `1 from${gap}writer`)
    ).toBe("ratking retired source name -> destination | 1 from writer");
  }
);

it.prop(
  "refusal normalizes each of its three fields without removing readable text",
  [count, control],
  ([n, delimiter]) => {
    expect(
      refusedLine(
        ` test${delimiter}operation`,
        ` reason${delimiter}number ${n}`,
        ` next${delimiter}step `
      )
    ).toBe(
      `ratking retire refused: test operation | reason number ${n} | next step`
    );
  }
);

it.prop(
  "an empty identity refusal reason gets a readable fallback instead of an empty field",
  [count, control],
  ([n, delimiter]) => {
    expect(noNameOutcome(delimiter.repeat(n))).toEqual({
      line: "ratking retire refused: this Pi has no Rat King name | no reason given | retire from the Pi that holds the name",
    });
  }
);
