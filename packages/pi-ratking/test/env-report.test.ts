import { assert, it } from "@effect/vitest";
import * as EnvReport from "@rat-king/lexicon/agentgraph.envReport";
import { truncateError } from "@rat-king/lexicon/env-report";
import { Arbitrary, Option, Schema } from "effect";

const Short = Schema.String.check(Schema.isMaxLength(64));

const Label = Schema.String.check(Schema.isMaxLength(128));

const records = Arbitrary.schema(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.agentgraph.envReport"),
    at: Schema.Literal("2030-01-01T00:00:00Z"),
    error: Schema.String.check(Schema.isMaxLength(1024)),
    fingerprint: Schema.optionalKey(Label),
    id: Schema.optionalKey(Short),
    lane: Schema.optionalKey(Short),
    ownerHint: Schema.optionalKey(Label),
    project: Schema.optionalKey(Label),
    reporter: Label,
    run: Schema.optionalKey(Label),
    thing: Schema.Struct({
      host: Schema.optionalKey(Short),
      kind: Schema.Literals([
        "tool",
        "credential",
        "host",
        "service",
        "model",
        "other",
      ]),
      name: Label,
    }),
    version: Schema.Literal("0.1"),
  })
);

const decode = Schema.decodeUnknownOption(EnvReport.Main);

it.prop("decodes generated env reports", [records], ([record]) => {
  assert.isTrue(Option.isSome(decode(record)));
});

it.prop(
  "refuses unknown fields on the report and inside thing",
  [records, Arbitrary.schema(Schema.String)],
  ([record, extra]) => {
    assert.isTrue(Option.isNone(decode({ ...record, extra })));

    assert.isTrue(
      Option.isNone(decode({ ...record, thing: { ...record.thing, extra } }))
    );
  }
);

const ascii = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ maximum: 0x7f, minimum: 0 }))
).pipe(Arbitrary.map((value) => String.fromCodePoint(value)));

const astral = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ maximum: 1_114_111, minimum: 65_536 }))
).pipe(Arbitrary.map((value) => String.fromCodePoint(value)));

it.prop(
  "accepts 1024 error code units and refuses 1025, not counting code points",
  [records, astral, ascii],
  ([record, pair, extra]) => {
    const error = pair.repeat(512);

    assert.isTrue(Option.isSome(decode({ ...record, error })));

    assert.isTrue(Option.isNone(decode({ ...record, error: error + extra })));
  }
);

const unit = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ maximum: 0xff_ff, minimum: 0 }))
).pipe(Arbitrary.map((value) => String.fromCodePoint(value)));

const utf16 = Arbitrary.array(unit).pipe(
  Arbitrary.map((units) => units.join(""))
);

const oversizedUtf16 = Arbitrary.array(unit, { minLength: 1025 }).pipe(
  Arbitrary.map((units) => units.join(""))
);

it.prop(
  "decodes arbitrary error text after truncation, including oversized input",
  [records, utf16, oversizedUtf16],
  ([record, text, oversized]) => {
    for (const error of [text, oversized]) {
      assert.isTrue(
        Option.isSome(decode({ ...record, error: truncateError(error) }))
      );
    }
  }
);

it.prop(
  "preserves fitting errors and truncates before a straddling surrogate pair",
  [ascii, astral],
  ([character, pair]) => {
    const marker = "…[truncated]";

    const prefix = character.repeat(1024 - marker.length - 1);

    const fits = prefix + pair + character.repeat(marker.length - 1);

    assert.equal(truncateError(fits), fits);

    assert.equal(truncateError(fits + character), prefix + marker);
  }
);
