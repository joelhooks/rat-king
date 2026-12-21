import { expect, it } from "@effect/vitest";
import { decode, encode } from "@ipld/dag-cbor";
import * as Runtime from "@rat-king/lexicon/runtime";
import { Arbitrary, Effect, Option, Result, Schema } from "effect";

import { canonicalDecode, equalBytes } from "../src/canonical.ts";

const samples = Arbitrary.schema(
  Schema.Uint8Array.check(Schema.isMaxLength(256))
);

it.prop(
  "byte equality matches the bytewise reference for unaligned views and tails",
  [samples, samples, Schema.Int],
  ([a, b, i]) => {
    const left = Uint8Array.of(0, ...a, 0).subarray(1, a.length + 1);
    const same = Uint8Array.of(0, 0, ...a).subarray(2);
    const changed = Uint8Array.from(same);
    const index = Math.abs(i) % Math.max(1, a.length);
    changed[index] = (changed[index] ?? 0) + 1;

    for (const right of [same, b, changed, left.subarray(1)]) {
      expect(equalBytes(left, right)).toBe(
        left.length === right.length &&
          left.every((byte, at) => byte === right[at])
      );
    }
  }
);

const data = Schema.decodeUnknownOption(Schema.toType(Runtime.Data));

const reference = (bytes: Uint8Array) => {
  try {
    const parsed = data(decode(bytes));

    if (Option.isNone(parsed)) {
      return "Invalid data model";
    }

    const encoded = encode(parsed.value);

    return bytes.length === encoded.length &&
      encoded.every((byte, at) => byte === bytes[at])
      ? "accepted"
      : "Noncanonical CBOR";
  } catch {
    return "Invalid CBOR";
  }
};

const lengths = Schema.Literals([32_767, 32_768, 50_000, 65_535, 65_536]);

it.effect.prop(
  "large signing and body byte strings agree with full canonical re-encoding, including map order and mutations",
  [
    lengths,
    Schema.Int,
    samples,
    Schema.Literals(["canonicalSigningBytes", "body"]),
  ],
  ([length, i, extra, key]) =>
    Effect.gen(function* checkCanonical() {
      const field = new Uint8Array(length).fill(i);

      const wire = encode({
        a: 1,
        [key]: field,
        futureExtensionAfterPayload: extra,
      });

      const changed = Uint8Array.from(wire);
      const index = Math.abs(i) % changed.length;
      changed[index] = (changed[index] ?? 0) + 1;
      const unsorted = Uint8Array.from(wire);
      unsorted.set(wire.subarray(4), 1);
      unsorted.set(wire.subarray(1, 4), wire.length - 3);

      for (const bytes of [wire, changed, unsorted, wire.subarray(0, -1)]) {
        const result = yield* canonicalDecode(bytes).pipe(Effect.result);
        expect(
          Result.isSuccess(result) ? "accepted" : result.failure.reason
        ).toBe(reference(bytes));
      }
    }),
  { arbitrary: { runs: 30 } }
);
