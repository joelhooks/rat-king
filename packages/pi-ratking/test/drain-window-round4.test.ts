import { it } from "@effect/vitest";
import { ConfigProvider, Effect, Schema } from "effect";
import { expect } from "vitest";

import { drainSetting, drainWindow } from "../src/drained.ts";

const int = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const cap = 2_147_483_647;

const parse = (value: string) => {
  const warnings: string[] = [];

  const millis = drainWindow(value, (warning) => {
    warnings.push(warning);
  });

  return { millis, warnings };
};

it.prop(
  "a fractional millisecond is rounded up so a drain cannot exit early",
  [int(0, 20_000)],
  ([n]) => {
    expect(parse(String((n + 0.25) / 60_000))).toEqual({
      millis: n + 1,
      warnings: [],
    });
  }
);

it.prop(
  "positive windows near the signed timer ceiling remain valid up to and including the ceiling",
  [int(0, 1000)],
  ([gap]) => {
    const value = (cap - gap - 0.25) / 60_000;
    expect(parse(String(value))).toEqual({ millis: cap - gap, warnings: [] });
  }
);

it.prop(
  "a duration over the timer ceiling warns and disables automatic exit instead of wrapping",
  [int(0, 1000)],
  ([extra]) => {
    const result = parse(String((cap + extra + 0.25) / 60_000));
    expect(result.millis).toBeNull();
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("within the timer range");
  }
);

it.prop(
  "nonpositive numeric settings are invalid, not countdowns",
  [int(-1000, 0)],
  ([minutes]) => {
    const result = parse(String(minutes));
    expect(result.millis).toBeNull();
    expect(result.warnings).toHaveLength(1);
  }
);

it.prop(
  "malformed numeric strings cannot silently arm an automatic exit",
  [int(1, 1000), Schema.Literals(["mins", ";", "ms"])],
  ([n, suffix]) => {
    const result = parse(`${n}${suffix}`);
    expect(result.millis).toBeNull();
    expect(result.warnings).toHaveLength(1);
  }
);

it.effect.prop(
  "whitespace-only configured values become a quiet opt-out",
  [int(1, 50), Schema.Literals([" ", "\t", "\r\n"])],
  ([n, space]) =>
    Effect.gen(function* quietDisabled() {
      const value = yield* drainSetting.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { RATKING_EXIT_WHEN_DRAINED: space.repeat(n) },
            })
          )
        )
      );

      expect(parse(value)).toEqual({ millis: null, warnings: [] });
    })
);
