import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { ancestorsOf, parentFromPs, parentFromStat } from "../src/ancestry.ts";

const pid = Schema.Int.check(Schema.isBetween({ maximum: 65_000, minimum: 2 }));

it.prop(
  "proc stat parsing uses the state and parent after the final process-name parenthesis",
  [pid, Schema.Literals(["(worker) suffix", "worker) S 99", "worker spaces)"])],
  ([parent, command]) => {
    expect(parentFromStat(`1 (${command}) S ${parent} ${parent + 1} 4 5`)).toBe(
      parent
    );
  }
);

it.prop(
  "proc stat with a missing or impossible parent does not produce PID zero or a fraction",
  [pid, Schema.Literals(["", "-1", "0", "1.5", "missing"])],
  ([n, field]) => {
    expect(parentFromStat(`${n} (worker) S ${field}`)).toBeNull();
  }
);

it.prop(
  "ps accepts a padded positive integer parent",
  [pid, Schema.Literals([" ", "\t", "\r\n"])],
  ([n, padding]) => {
    expect(parentFromPs(`${padding}${n}${padding}`)).toBe(n);
  }
);

it.prop(
  "ps will never use a signed nonpositive or fractional parent as a process ID",
  [pid],
  ([n]) => {
    expect(parentFromPs(`-${n}`)).toBeNull();
    expect(parentFromPs(`${n}.25`)).toBeNull();
  }
);

it.prop(
  "ps will not guess a parent from multiple numeric fields",
  [pid, pid, Schema.Literals([" ", "\t", "\n"])],
  ([a, b, gap]) => {
    expect(parentFromPs(`${a}${gap}${b}`)).toBeNull();
  }
);

it.prop(
  "ancestor search visits no more than 64 parents even for unbounded acyclic metadata",
  [pid],
  ([n]) => {
    const chain = ancestorsOf(n, (p) => p + 1);
    expect(chain).toHaveLength(64);
    expect(chain[0]).toBe(n + 1);
    expect(chain.at(-1)).toBe(n + 64);
  }
);
