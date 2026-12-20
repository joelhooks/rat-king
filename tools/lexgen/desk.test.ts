// @effect-diagnostics nodeBuiltinImport:off -- Public fixture parity uses exact JSON files.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { Lexicons, parseLexiconDoc } from "@atproto/lexicon";
import { expect, it } from "@effect/vitest";
import { Arbitrary, DateTime, Effect, Schema } from "effect";

import * as DeskGuard from "../../packages/lexicon/desk-guard.ts";
import * as Answer from "../../packages/lexicon/src/desk.answer.ts";
import * as Item from "../../packages/lexicon/src/desk.item.ts";
import * as Update from "../../packages/lexicon/src/desk.update.ts";

const json = (path: string) =>
  Schema.decodeUnknownSync(Schema.Json)(
    JSON.parse(readFileSync(new URL(path, import.meta.url), "utf-8"))
  );

const validators = new Lexicons(
  ["item", "answer", "update"].map((name) =>
    parseLexiconDoc(json(`../../lexicons/sh/mschf/ratking/desk/${name}.json`))
  )
);

for (const [name, codec] of [
  ["item", Item.Main],
  ["answer", Answer.Main],
  ["update", Update.Main],
] as const) {
  it(`desk ${name} shared fixture round-trips through both codecs`, () => {
    const raw = json(`../../packages/lexicon/test/fixtures/desk-${name}.json`);
    const decoded = Schema.decodeUnknownSync(codec)(raw);
    const encoded = Schema.encodeSync(codec)(decoded);
    expect(encoded).toEqual(raw);
    expect(
      validators.assertValidRecord(`sh.mschf.ratking.desk.${name}`, encoded)
    ).toEqual(raw);
  });
}

const Feedback = Schema.Struct({
  itemId: Schema.String,
  note: Schema.String,
  project: Schema.String,
  rows: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  text: Schema.String,
  values: Schema.Record(Schema.String, Schema.String),
});

it.prop(
  "desk feedback preserves arbitrary axis maps, row maps and notes both ways",
  [Arbitrary.schema(Feedback)],
  ([feedback]) => {
    const raw = {
      $type: "sh.mschf.ratking.desk.answer",
      inReplyTo: "3m5abcde23456",
      ...feedback,
    };

    const encoded = Schema.encodeSync(Answer.Main)(
      Schema.decodeUnknownSync(Answer.Main)(raw)
    );

    expect(encoded).toEqual(raw);
    expect(validators.assertValidRecord(raw.$type, encoded)).toEqual(raw);
  }
);

const musterDeskPhoneItem = {
  $type: "sh.mschf.ratking.desk.item",
  body: "Queue context",
  choices: [
    {
      key: "path",
      label: "Path",
      options: [
        { id: "hold", label: "Hold", outcome: "Keep it reversible" },
        { id: "ship", label: "Ship", outcome: "Go live" },
      ],
      suggest: "hold",
    },
  ],
  createdAt: "2026-10-10T19:00:00.000Z",
  itemId: "sample-001",
  kind: "decision",
  project: "rats-nest",
  refs: ["Receipt"],
  rows: {
    items: [{ label: "Codec", on: true, v: "codec" }],
    key: "checks",
    label: "Checks",
  },
  title: "Ship?",
  why: "Choose a reversible path",
};

it("a desk item in Muster's pre-extension shape decodes and encodes unchanged", () => {
  const encoded = Schema.encodeSync(Item.Main)(
    Schema.decodeUnknownSync(Item.Main)(musterDeskPhoneItem)
  );

  expect(encoded).toEqual(musterDeskPhoneItem);
  expect(
    validators.assertValidRecord(musterDeskPhoneItem.$type, encoded)
  ).toEqual(musterDeskPhoneItem);
});

const OneLine = Schema.String.check(Schema.isPattern(/^[^\r\n]*$/u));

const Extension = Schema.Struct({
  asker: Schema.Struct({ messageId: Schema.String, name: Schema.String }),
  assumes: Schema.Array(Schema.String).check(Schema.isMaxLength(8)),
  audience: Schema.Literals(["joel-only", "family-ok"]),
  default: Schema.String,
  dueByMillis: Schema.Int.check(
    Schema.isBetween({ maximum: 253_402_300_799_999, minimum: 0 })
  ),
  guard: Schema.Struct({
    class: Schema.Literals(["money", "signature", "outward"]),
    specifics: Schema.String,
  }),
  reversible: Schema.Struct({ value: Schema.Boolean, why: Schema.String }),
  stakes: OneLine,
  urgency: Schema.Literals(["now", "today", "later"]),
});

const extended = ({ dueByMillis, ...fields }: typeof Extension.Type) => ({
  ...musterDeskPhoneItem,
  ...fields,
  dueBy: DateTime.formatIso(DateTime.makeUnsafe(dueByMillis)),
});

it.prop(
  "the desk item extension fields round-trip through both codecs",
  [Arbitrary.schema(Extension)],
  ([fields]) => {
    const raw = extended(fields);

    const encoded = Schema.encodeSync(Item.Main)(
      Schema.decodeUnknownSync(Item.Main)(raw)
    );

    expect(encoded).toEqual(raw);
    expect(
      validators.assertValidRecord(musterDeskPhoneItem.$type, encoded)
    ).toEqual(raw);
  }
);

const offEnum = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      ![
        "now",
        "today",
        "later",
        "money",
        "signature",
        "outward",
        "joel-only",
        "family-ok",
      ].includes(value)
  )
);

it.prop(
  "a desk item with an unknown urgency, guard class or audience is refused by both codecs",
  [
    Arbitrary.schema(Extension),
    Arbitrary.schema(offEnum),
    Arbitrary.schema(Schema.Literals(["urgency", "class", "audience"])),
  ],
  ([fields, bad, slot]) => {
    const raw = extended(fields);

    const corrupt =
      slot === "class"
        ? { ...raw, guard: { ...fields.guard, class: bad } }
        : { ...raw, [slot]: bad };

    expect(Schema.decodeUnknownExit(Item.Main)(corrupt)._tag).toBe("Failure");
    expect(() =>
      validators.assertValidRecord(musterDeskPhoneItem.$type, corrupt)
    ).toThrow();
  }
);

const Overrun = Schema.Union([
  Schema.Struct({
    assumes: Schema.Array(Schema.String).check(Schema.isMinLength(9)),
  }),
  Schema.Struct({
    stakes: Schema.String.check(Schema.isPattern(/[\r\n]/u)),
  }),
]);

it.prop(
  "a desk item with more than 8 assumptions or multi-line stakes is refused",
  [Arbitrary.schema(Extension), Arbitrary.schema(Overrun)],
  ([fields, overrun]) => {
    expect(
      Schema.decodeUnknownExit(Item.Main)({ ...extended(fields), ...overrun })
        ._tag
    ).toBe("Failure");
  }
);

const NotLowerHex64 = Schema.Union([
  Schema.String.check(
    Schema.makeFilter((value) => !/^[0-9a-f]{64}$/u.test(value))
  ),
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{63}$/u)),
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{65}$/u)),
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{0,63}[A-F][0-9a-f]{0,63}$/u)),
]).check(Schema.makeFilter((value) => !/^[0-9a-f]{64}$/u.test(value)));

const answer = {
  $type: "sh.mschf.ratking.desk.answer",
  inReplyTo: "3m5abcde23456",
  itemId: "sample-001",
  project: "rats-nest",
  values: { path: "hold" },
};

it.prop(
  "a desk answer whose specificsHash is not 64 lowercase hex digits is refused",
  [Arbitrary.schema(NotLowerHex64)],
  ([specificsHash]) => {
    expect(
      Schema.decodeUnknownExit(Answer.Main)({ ...answer, specificsHash })._tag
    ).toBe("Failure");
  }
);

const WellFormed = Schema.String.check(
  Schema.makeFilter(
    (text) => new TextDecoder().decode(new TextEncoder().encode(text)) === text
  )
);

it.effect.prop(
  "specificsHash is SHA-256 of the NFC UTF-8 specifics and the answer codec accepts it",
  [Arbitrary.schema(WellFormed)],
  ([specifics]) =>
    Effect.gen(function* hashes() {
      const specificsHash = yield* DeskGuard.specificsHash(specifics);

      expect(specificsHash).toBe(
        createHash("sha256")
          .update(specifics.normalize("NFC"), "utf-8")
          .digest("hex")
      );

      const raw = { ...answer, specificsHash };
      const decoded = yield* Schema.decodeUnknownEffect(Answer.Main)(raw);

      expect(yield* Schema.encodeEffect(Answer.Main)(decoded)).toEqual(raw);
    })
);

const Composable = Schema.Array(
  Schema.Union([
    WellFormed,
    Schema.Literals([
      "\u00E9",
      "e\u0301",
      "\u00C5",
      "A\u030A",
      "\u1E69",
      "s\u0323\u0307",
    ]),
  ])
);

it.effect.prop(
  "canonically equal NFC and NFD spellings of specifics hash the same",
  [Arbitrary.schema(Composable)],
  ([pieces]) =>
    Effect.gen(function* canonical() {
      const text = pieces.join("");

      expect(yield* DeskGuard.specificsHash(text.normalize("NFD"))).toBe(
        yield* DeskGuard.specificsHash(text.normalize("NFC"))
      );
    })
);

it.effect.prop(
  "specifics with a lone UTF-16 surrogate are refused before hashing",
  [
    Arbitrary.schema(WellFormed),
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 0xdf_ff, minimum: 0xd8_00 }))
    ),
    Arbitrary.schema(WellFormed),
  ],
  ([before, unit, after]) =>
    Effect.gen(function* lone() {
      const error = yield* DeskGuard.specificsHash(
        before + String.fromCodePoint(unit) + after
      ).pipe(Effect.flip);

      expect(error._tag).toBe("SpecificsIllFormed");
    })
);
