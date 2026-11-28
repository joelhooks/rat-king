import { it } from "@effect/vitest";
import { DateTime, Result, Schema } from "effect";
import { expect } from "vitest";

import {
  parseMaintenance,
  resolveUntil,
} from "../../../stacks/nest/maintenance-command.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const count = integer(1, 800);

const epoch = integer(1_700_000_000_000, 1_800_000_000_000);

const start = (n: number) => [
  "start",
  "--owner",
  `operator-${n}`,
  "--instance",
  `fixture-${n}`,
  "--until",
  `+${n}m`,
];

const valid = (n: number) => [...start(n), "--reason", ` fixture work ${n} `];

it.prop(
  "maintenance start trims surrounding whitespace in the operator reason and defaults grace to five minutes",
  [count],
  ([n]) => {
    expect(parseMaintenance(valid(n))).toEqual(
      Result.succeed({
        action: "start",
        graceMinutes: 5,
        instance: `fixture-${n}`,
        owner: `operator-${n}`,
        reason: `fixture work ${n}`,
        until: `+${n}m`,
      })
    );
  }
);

it.prop(
  "a whitespace-only reason never authorizes a maintenance start",
  [integer(1, 40), Schema.Literals([" ", "\t", "\n", "\u00A0"])],
  ([n, whitespace]) => {
    expect(
      Result.isFailure(
        parseMaintenance([...start(n), "--reason", whitespace.repeat(n)])
      )
    ).toBe(true);
  }
);

it.prop(
  "each of the start action's four identifying flags is required",
  [count],
  ([n]) => {
    const input = valid(n);

    for (let flag = 1; flag < input.length; flag += 2) {
      expect(Result.isFailure(parseMaintenance(input.toSpliced(flag, 2)))).toBe(
        true
      );
    }
  }
);

it.prop(
  "maintenance grace parses explicit zero and up to three digits without silently clamping it",
  [integer(0, 999)],
  ([graceMinutes]) => {
    const parsed = parseMaintenance([
      ...valid(graceMinutes),
      "--grace-minutes",
      String(graceMinutes),
    ]);

    expect(parsed).toEqual(
      Result.succeed({
        action: "start",
        graceMinutes,
        instance: `fixture-${graceMinutes}`,
        owner: `operator-${graceMinutes}`,
        reason: `fixture work ${graceMinutes}`,
        until: `+${graceMinutes}m`,
      })
    );
  }
);

it.prop(
  "non-integer, negative, and overlong grace arguments are refused rather than partially parsed",
  [count],
  ([n]) => {
    for (const grace of [`${n}.5`, `-${n}`, String(n + 1000), `${n}m`]) {
      expect(
        Result.isFailure(
          parseMaintenance([...valid(n), "--grace-minutes", grace])
        )
      ).toBe(true);
    }
  }
);

it.prop(
  "list and end reject extra flags rather than applying them to a different maintenance action",
  [count, Schema.Literals(["list", "end"])],
  ([n, action]) => {
    const args =
      action === "list" ? ["list"] : ["end", "--instance", `fixture-${n}`];

    expect(Result.isSuccess(parseMaintenance(args))).toBe(true);
    expect(
      Result.isFailure(parseMaintenance([...args, "--until", `+${n}m`]))
    ).toBe(true);
  }
);

it.prop(
  "relative maintenance clocks accept twelve hours exactly in either unit but not a longer outage",
  [epoch],
  ([now]) => {
    expect(resolveUntil("+12h", now)).toEqual(Result.succeed(now + 43_200_000));
    expect(resolveUntil("+720m", now)).toEqual(
      Result.succeed(now + 43_200_000)
    );
    expect(Result.isFailure(resolveUntil("+721m", now))).toBe(true);
  }
);

it.prop(
  "relative hours and minutes describe the same instant inside the maintenance budget",
  [epoch, integer(1, 11)],
  ([now, hours]) => {
    const until = Result.succeed(now + hours * 3_600_000);
    expect(resolveUntil(`+${hours}h`, now)).toEqual(until);
    expect(resolveUntil(`+${hours * 60}m`, now)).toEqual(until);
  }
);

it.prop(
  "a bare local ISO timestamp cannot reserve a maintenance window",
  [epoch, count],
  ([now, minutes]) => {
    const until = now + minutes * 1000;
    const explicit = DateTime.formatIso(DateTime.makeUnsafe(until));
    expect(resolveUntil(explicit, now)).toEqual(Result.succeed(until));
    expect(Result.isFailure(resolveUntil(explicit.slice(0, -1), now))).toBe(
      true
    );
  }
);

it.prop(
  "an ISO maintenance deadline at or before now is refused even with an explicit timezone",
  [epoch, count],
  ([now, old]) => {
    for (const at of [now, now - old]) {
      expect(
        Result.isFailure(
          resolveUntil(DateTime.formatIso(DateTime.makeUnsafe(at)), now)
        )
      ).toBe(true);
    }
  }
);
