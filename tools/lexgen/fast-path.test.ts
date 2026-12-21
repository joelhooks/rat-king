import { Lexicons } from "@atproto/lexicon";
import type { LexString } from "@atproto/lexicon";
import { expect, it } from "@effect/vitest";
import { Arbitrary, Option, Schema } from "effect";

import { Guess } from "../../packages/lexicon/src/agentgraph.checkin.ts";
import * as Runtime from "../../packages/lexicon/src/runtime.ts";

const cid = `bafkrei${"a".repeat(52)}`;

const examples = {
  "at-uri": "at://example.org/app.bsky.feed.post/abc",
  cid,
  datetime: "2026-01-02T03:04:05Z",
  did: "did:plc:example",
  handle: "example.org",
  nsid: "app.bsky.feed.post",
  tid: "3jzfcijpj2z2a",
  uri: "https://example.org/",
} as const;

const compareString = (definition: LexString, valid: string) => {
  const id = "sh.mschf.ratking.lexgen";

  const original = new Lexicons([
    {
      defs: {
        main: {
          properties: { value: definition },
          required: ["value"],
          type: "object",
        },
      },
      id,
      lexicon: 1,
    },
  ]);

  const decode = Schema.decodeUnknownOption(Runtime.lexString(definition));
  const encode = Schema.encodeUnknownOption(Runtime.lexString(definition));

  return (suffix: string) => {
    for (const value of [
      valid,
      suffix,
      valid + suffix,
      `${valid}!`,
      valid.slice(0, -1),
    ]) {
      const expected = original.validate(id, { value }).success;
      expect(Option.isSome(decode(value)), value).toBe(expected);
      expect(Option.isSome(encode(value)), value).toBe(expected);
    }
  };
};

const strings = [
  compareString({ format: "language", type: "string" }, "zh-Hant-TW"),
  compareString({ format: "record-key", type: "string" }, "example:1"),
  compareString({ format: "at-identifier", type: "string" }, examples.handle),
  compareString({ format: "at-identifier", type: "string" }, examples.did),
  compareString({ format: "uri", type: "string" }, "did:web:example.org#key"),
  compareString({ format: "datetime", type: "string" }, "2026-01-02T03:04:05"),
  compareString(
    { format: "datetime", type: "string" },
    "2026-01-02T03:04:05-00:00"
  ),
  compareString({ format: "datetime", type: "string" }, "0000-01-01T00:00:00Z"),
  compareString(
    { format: "cid", type: "string" },
    `bafkqasy${"a".repeat(120)}`
  ),
  compareString({ format: "cid", type: "string" }, `bafkqat${"a".repeat(122)}`),
  compareString({ format: "at-uri", type: "string" }, examples["at-uri"]),
  compareString({ format: "cid", type: "string" }, examples.cid),
  compareString({ format: "datetime", type: "string" }, examples.datetime),
  compareString({ format: "did", type: "string" }, examples.did),
  compareString({ format: "handle", type: "string" }, examples.handle),
  compareString({ format: "nsid", type: "string" }, examples.nsid),
  compareString({ format: "tid", type: "string" }, examples.tid),
  compareString({ format: "uri", type: "string" }, examples.uri),
  compareString({ format: "cid", type: "string" }, `Qm${"a".repeat(44)}`),
  compareString({ maxLength: 9, minLength: 2, type: "string" }, "🐀"),
  compareString({ maxGraphemes: 2, minGraphemes: 1, type: "string" }, "👨‍👩‍👧"),
  compareString({ enum: ["a", "b"], type: "string" }, "b"),
  compareString({ const: "literal", type: "string" }, "literal"),
];

it.prop(
  "string formats and limits agree with the Lexicons validator",
  [
    Arbitrary.schema(Schema.String),
    Arbitrary.schema(
      Schema.Array(
        Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 0 }))
      ).check(Schema.isMaxLength(12))
    ),
    Schema.Literals(["\uD800", "\uDFFF", "漢", "🐀", "e\u0301", "👩‍🚀"]),
  ],
  ([plain, units, cluster]) => {
    const suffix = plain + cluster + String.fromCodePoint(...units);

    for (const check of strings) {
      check(plain);
      check(cluster);
      check(suffix);
    }
  }
);

const fields = Schema.Struct({
  n: Schema.Int,
  name: Schema.optionalKey(Schema.String),
});

const original = Schema.StructWithRest(fields, [
  Schema.Record(Schema.String, Runtime.Data),
]);

const updated = Runtime.lexObject(fields);

const oldOuter = Schema.StructWithRest(Schema.Struct({ child: original }), [
  Schema.Record(Schema.String, Runtime.Data),
]);

const outer = Runtime.lexObject(Schema.Struct({ child: updated }));

const strict = Runtime.lexObject(fields, true);

const oldStrict = original.check(
  Schema.makeFilter((value) =>
    Object.keys(value).every((key) => Object.hasOwn(fields.fields, key))
  )
);

const compare = (
  before: Schema.Codec<unknown, unknown>,
  after: Schema.Codec<unknown, unknown>
) => {
  const oldDecode = Schema.decodeUnknownOption(before);
  const newDecode = Schema.decodeUnknownOption(after);
  const oldEncode = Schema.encodeUnknownOption(before);
  const newEncode = Schema.encodeUnknownOption(after);

  return (
    input:
      | { readonly n: number | string }
      | { readonly child: { readonly n: number | string } }
  ) => {
    const decoded = oldDecode(input);
    expect(newDecode(input)).toStrictEqual(decoded);
    expect(newEncode(input)).toStrictEqual(oldEncode(input));

    if (Option.isSome(decoded)) {
      expect(newEncode(decoded.value)).toStrictEqual(oldEncode(decoded.value));
    }
  };
};

const checkOpen = compare(oldOuter, outer);

const checkStrict = compare(oldStrict, strict);

const checkMap = compare(original, updated);

const oldGuess = Schema.StructWithRest(Guess.schema, [
  Schema.Record(Schema.String, Runtime.Data),
]).check(
  Schema.makeFilter((value) =>
    Object.keys(value).every((key) => Object.hasOwn(Guess.schema.fields, key))
  )
);

it.prop(
  "Guess retains the Data integer boundary on otherwise valid packet counts",
  [Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }))],
  ([n]) => {
    for (const packets of [1.5, n, n + 0.5]) {
      const guess = {
        model: "sample",
        packets,
        thinking: "low",
        workType: "bugfix",
      };

      for (const value of [{ packets }, guess]) {
        const before = Schema.decodeUnknownOption(oldGuess)(value);
        expect(Schema.decodeUnknownOption(Guess)(value)).toStrictEqual(before);
        expect(Option.isSome(before)).toBe(
          value === guess && Number.isInteger(packets)
        );
      }
    }
  }
);

const paths = (child: Schema.Codec<Runtime.LexMap, Runtime.LexJsonMap>) =>
  Schema.Struct({
    children: Schema.optionalKey(
      Schema.Array(Schema.Union([Schema.Boolean, child]))
    ),
  });

const legacyPaths = Schema.StructWithRest(paths(original), [
  Schema.Record(Schema.String, Runtime.Data),
]);

const newPaths = Runtime.lexObject(paths(updated));

it.prop(
  "optional arrays and unions preserve the nested wrapper boundary",
  [Arbitrary.schema(fields), Schema.Literals(["$bytes", "$link", "future"])],
  ([base, key]) => {
    const input = { children: [true, { ...base, [key]: cid }] };
    expect(Schema.decodeUnknownOption(newPaths)(input)).toStrictEqual(
      Schema.decodeUnknownOption(legacyPaths)(input)
    );
    expect(Schema.encodeUnknownOption(newPaths)(input)).toStrictEqual(
      Schema.encodeUnknownOption(legacyPaths)(input)
    );
  }
);

it.prop(
  "open, nested and strict objects preserve the old extension and Data boundary",
  [Arbitrary.schema(fields), Schema.String, Schema.Int],
  ([base, key, n]) => {
    for (const extra of [
      { [key]: [n, null, key, true] },
      { future: { $bytes: "AQI=" } },
      { future: { $link: cid } },
      { future: { $bytes: "AQI=", key } },
      { future: { $link: cid, key } },
      { future: undefined },
      { future: 0.25 },
      { $bytes: "AQI=" },
      { $link: cid },
      { ["__proto__"]: key },
      { n: key },
      {},
    ]) {
      const child = { ...base, ...extra };
      checkOpen({ child });
      checkStrict(child);
      checkMap(child);
    }
  }
);
