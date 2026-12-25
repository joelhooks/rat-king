import { it } from "@effect/vitest";
import { Arbitrary, Effect, Result, Schema } from "effect";
import { expect } from "vitest";

import { jsonBody } from "../src/json-body.ts";

const Plain = Schema.String.check(Schema.isPattern(/^[a-zé/$#. -]{1,12}$/u));

const Unsafe = Schema.Struct({
  after: Schema.String.check(Schema.isMaxLength(6)),
  before: Schema.String.check(Schema.isMaxLength(6)),
  character: Schema.Literals(["\\", '"', "\n", "\u0000", "\u001F"]),
});

const post = (body: string) =>
  jsonBody(
    new Request("https://mail.example.invalid/", { body, method: "POST" })
  );

it.effect.prop(
  "a request passes unchanged unless one of its field names needs an escape, and the refusal names only the position",
  [
    Schema.Record(Plain, Schema.String),
    Arbitrary.array(
      Arbitrary.schema(
        Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 0 }))
      ),
      { maxLength: 6 }
    ),
    Unsafe,
  ],
  ([fields, depths, { after, before, character }]) =>
    Effect.gen(function* fieldNames() {
      const name = `${before}${character}${after}`;

      const nest = (inner: Schema.Json) => {
        let value = inner;

        for (const depth of depths) {
          value =
            depth === 0
              ? { ...fields, zz: value }
              : [...Array.from({ length: depth - 1 }, () => name), value];
        }

        return value;
      };

      const accepted = nest({ ...fields, text: name });
      expect(yield* post(JSON.stringify(accepted))).toEqual(accepted);

      const refused = yield* post(
        JSON.stringify(nest({ ...fields, [name]: 1 }))
      ).pipe(Effect.result);

      const failed = Result.isFailure(refused) ? refused.failure : undefined;

      expect(failed).toMatchObject({ error: "InvalidRequest", status: 400 });
      expect(failed?.message).toMatch(
        /^Field name at position [\d.]+ contains a character JSON must escape$/u
      );
    })
);

it.effect("a refusal names the position of the field, level by level", () =>
  Effect.gen(function* fieldPosition() {
    const refused = yield* post(
      String.raw`{"a":[0,{"b":1},{"c":2,"d":{"x\\y":1}}]}`
    ).pipe(Effect.result);

    const failed = Result.isFailure(refused) ? refused.failure : undefined;

    expect(failed?.message).toBe(
      "Field name at position 1.3.2.1 contains a character JSON must escape"
    );
  })
);
