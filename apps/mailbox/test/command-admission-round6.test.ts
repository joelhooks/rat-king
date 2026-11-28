import { it } from "@effect/vitest";
import { DateTime, Effect, Result, Schema, Stream } from "effect";
import { expect } from "vitest";

import { SUMMARY_MAX } from "../../../packages/mailbox-client/src/index.ts";
import { readFrontDeskInput } from "../../../stacks/nest/front-desk-command.ts";
import {
  parseMaintenance,
  resolveUntil,
} from "../../../stacks/nest/maintenance-command.ts";

const encoder = new TextEncoder();

const sample = (n: number) => ({
  body: `message ${n}`,
  id: `fixture-${n}`,
  quiet: false,
  summary: "fixture",
});

const read = (
  payload: Readonly<Record<string, string | number | boolean | null>>
) => readFrontDeskInput(Stream.make(encoder.encode(JSON.stringify(payload))));

const epoch = Schema.Int.check(
  Schema.isBetween({ maximum: 1_800_000_000_000, minimum: 1_700_000_000_000 })
);

it.prop(
  "maintenance rejects a flag with no value, rather than silently applying a shorter command",
  [Schema.Int],
  ([n]) => {
    const result = parseMaintenance([
      "end",
      "--instance",
      `fixture-${n}`,
      "--owner",
    ]);

    expect(Result.isFailure(result) && result.failure).toContain("pairs");
  }
);

it.prop(
  "bare maintenance flag names cannot bind operands",
  [Schema.Int],
  ([n]) => {
    expect(
      Result.isFailure(parseMaintenance(["end", "instance", `fixture-${n}`]))
    ).toBe(true);
  }
);

it.prop(
  "maintenance start refuses flags outside the start vocabulary",
  [Schema.Int],
  ([n]) => {
    const start = [
      "start",
      "--instance",
      `fixture-${n}`,
      "--until",
      "+5m",
      "--owner",
      "operator",
      "--reason",
      "work",
    ];

    expect(Result.isSuccess(parseMaintenance(start))).toBe(true);
    expect(
      Result.isFailure(parseMaintenance([...start, `--unknown-${n}`, "value"]))
    ).toBe(true);
  }
);

it.prop(
  "explicit timezone offsets denote the same maintenance deadline as UTC",
  [epoch, Schema.Literals(["+05:30", "-04:00", "+00:00"])],
  ([now, offset]) => {
    const until = now + 300_000;
    const minutes = { "+00:00": 0, "+05:30": 330, "-04:00": -240 }[offset];

    const display = DateTime.formatIso(
      DateTime.makeUnsafe(until + minutes * 60_000)
    ).slice(0, -1);

    expect(resolveUntil(`${display}${offset}`, now)).toEqual(
      Result.succeed(until)
    );
  }
);

it.prop(
  "a timezone suffix cannot make an unreadable date a valid deadline",
  [epoch, Schema.Int.check(Schema.isBetween({ maximum: 99, minimum: 13 }))],
  ([now, month]) => {
    const date = DateTime.formatIso(DateTime.makeUnsafe(now));

    const result = resolveUntil(
      `${date.slice(0, 5)}${month}${date.slice(7)}`,
      now
    );

    expect(Result.isFailure(result) && result.failure).toContain("Unreadable");
  }
);

it.prop(
  "relative zero never opens a maintenance window",
  [epoch, Schema.Literals(["m", "h"])],
  ([now, unit]) => {
    expect(Result.isFailure(resolveUntil(`+0${unit}`, now))).toBe(true);
  }
);

it.effect.prop(
  "front desk accepts a stream of exactly 64 KiB including JSON whitespace",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* fullInput() {
      const payload = sample(n);
      const data = encoder.encode(JSON.stringify(payload));
      const padding = encoder.encode(" ".repeat(65_536 - data.length));
      expect(yield* readFrontDeskInput(Stream.make(data, padding))).toEqual(
        payload
      );
      expect(
        yield* readFrontDeskInput(
          Stream.make(data, padding, encoder.encode(" "))
        ).pipe(Effect.isFailure)
      ).toBe(true);
    })
);

it.effect.prop(
  "a UTF-8 codepoint split across stdin chunks is decoded once, after assembly",
  [Schema.Int, Schema.Literals(["é", "漢", "🙂"])],
  ([n, char]) =>
    Effect.gen(function* splitInput() {
      const payload = { ...sample(n), body: char };
      const text = JSON.stringify(payload);
      const bytes = encoder.encode(text);
      const index = text.indexOf(char) + 1;
      expect(
        yield* readFrontDeskInput(
          Stream.make(bytes.slice(0, index), bytes.slice(index))
        )
      ).toEqual(payload);
    })
);

it.effect.prop(
  "malformed UTF-8 must not become replacement characters in accepted mail",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* invalidInput() {
      const text = JSON.stringify({ ...sample(n), body: "!" });
      const bytes = encoder.encode(text);
      bytes[text.indexOf("!")] = 0xff;
      expect(
        yield* readFrontDeskInput(Stream.make(bytes)).pipe(Effect.isFailure)
      ).toBe(true);
    })
);

it.effect.prop(
  "front desk refuses extra fields rather than silently dropping them",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* extraFields() {
      expect(
        yield* read({ ...sample(n), extra: n }).pipe(Effect.isFailure)
      ).toBe(true);
    })
);

it.effect.prop(
  "front desk requires an explicit boolean quiet decision",
  [Schema.Int, Schema.NullOr(Schema.Literals(["false", "true"]))],
  ([n, quiet]) =>
    Effect.gen(function* quietDecision() {
      expect(yield* read({ ...sample(n), quiet }).pipe(Effect.isFailure)).toBe(
        true
      );
    })
);

it.effect.prop(
  "front desk id has its own 256-character bound",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* idLimit() {
      const id = `fixture-${n}`.padEnd(256, "x");
      expect((yield* read({ ...sample(n), id })).id).toBe(id);
      expect(
        yield* read({ ...sample(n), id: `${id}x` }).pipe(Effect.isFailure)
      ).toBe(true);
    })
);

it.effect.prop(
  "front desk bodies accept their character limit before the stream limit",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* bodyLimit() {
      const body = `fixture-${n}`.padEnd(24_576, "x");
      expect((yield* read({ ...sample(n), body })).body).toBe(body);
      expect(
        yield* read({ ...sample(n), body: `${body}x` }).pipe(Effect.isFailure)
      ).toBe(true);
    })
);

it.effect.prop(
  "front desk enforces the mailbox summary contract at ingress",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* summaryLimit() {
      const summary = `fixture-${n}`.padEnd(SUMMARY_MAX, "x");
      expect((yield* read({ ...sample(n), summary })).summary).toBe(summary);
      expect(
        yield* read({ ...sample(n), summary: `${summary}x` }).pipe(
          Effect.isFailure
        )
      ).toBe(true);
    })
);
