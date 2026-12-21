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

const join = (...parts: Uint8Array[]) => {
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;

  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }

  return bytes;
};

it.effect.prop(
  "large CBOR fields distinguish noncanonical maps from decoder refusals and canonical alternatives",
  [
    Schema.Literals([32_768, 50_000, 65_535]),
    Schema.Int,
    Schema.Literals(["body", "canonicalSigningBytes"]),
  ],
  ([length, seed, field]) =>
    Effect.gen(function* adversarial() {
      const big = new Uint8Array(length).fill(seed);
      const key = encode(field);
      const value = encode(big);
      const large = join(key, value);
      const small = join(key, encode(big.subarray(0, 3)));
      const first = join(encode("a"), encode(1));
      const pair = Uint8Array.of(0xa2);
      const prefix = join(pair, first, key);
      const baseline = join(prefix, value);

      const wrongLength = (size: number) => {
        const encoded = encode(new Uint8Array(size));

        return join(prefix, encoded.subarray(0, -size), big);
      };

      const noncanonical = [
        join(pair, large, first),
        join(
          pair,
          encode("a"),
          Uint8Array.of(0xfb, 0x3f, 0xf0, 0, 0, 0, 0, 0, 0),
          large
        ),
      ];

      const refused = [
        join(pair, large, small),
        join(pair, small, large),
        join(prefix, Uint8Array.of(0x5a, 0, 0), value.subarray(1)),
        join(
          prefix,
          Uint8Array.of(0x5f),
          encode(big.subarray(0, 1024)),
          encode(big.subarray(1024)),
          Uint8Array.of(0xff)
        ),
        join(Uint8Array.of(0xbf), first, large, Uint8Array.of(0xff)),
        join(Uint8Array.of(0xb8, 2), first, large),
        join(
          pair,
          first,
          Uint8Array.of(0x78, field.length),
          key.subarray(1),
          value
        ),
        join(pair, encode("a"), Uint8Array.of(0x18, 1), large),
        join(baseline, Uint8Array.of(0)),
        join(baseline, encode({ a: 1 })),
        join(prefix, Uint8Array.of(0xd8, 42), value),
        join(prefix, Uint8Array.of(0xd8, 64), value),
        wrongLength(length + 1),
        wrongLength(length - 1),
        join(Uint8Array.of(0xa3), first, large),
      ];

      const accepted = [
        baseline,
        encode({ [field]: "a".repeat(length) }),
        encode({ body: big, canonicalSigningBytes: big }),
        encode({ body: big, canonicalSigningBytes: big.subarray(0, 10) }),
        encode({ a: { [field]: big } }),
        encode([big, 1]),
      ];

      for (const [expected, wires] of Object.entries({
        "Invalid CBOR": refused,
        "Noncanonical CBOR": noncanonical,
        accepted,
      })) {
        for (const bytes of wires) {
          expect(reference(bytes)).toBe(expected);
          const result = yield* canonicalDecode(bytes).pipe(Effect.result);
          expect(
            Result.isSuccess(result) ? "accepted" : result.failure.reason
          ).toBe(expected);
        }
      }
    }),
  { arbitrary: { runs: 10 } }
);
