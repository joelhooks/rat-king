import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { canonical, canonicalDecode } from "../src/canonical.ts";

const small = Schema.Int.check(Schema.isBetween({ maximum: 23, minimum: 0 }));

it.effect.prop(
  "the envelope decoder requires canonical map-key order even when the map has valid values",
  [small, small],
  ([a, b]) =>
    Effect.gen(function* mapOrdering() {
      const value = { a, b };
      const sorted = Uint8Array.of(0xa2, 0x61, 0x61, a, 0x61, 0x62, b);
      const reversed = Uint8Array.of(0xa2, 0x61, 0x62, b, 0x61, 0x61, a);

      expect(canonical(value)).toEqual(sorted);
      expect(yield* canonicalDecode(sorted)).toEqual(value);
      expect(
        yield* canonicalDecode(reversed).pipe(Effect.result)
      ).toHaveProperty("failure.reason", "Noncanonical CBOR");
    })
);

it.effect.prop(
  "a truncated byte string stays an invalid CBOR error rather than a decoded partial value",
  [small],
  ([n]) =>
    Effect.gen(function* truncatedItem() {
      const bytes = canonical(new Uint8Array(n + 1).fill(0x61));

      expect(
        yield* canonicalDecode(bytes.subarray(0, -1)).pipe(Effect.result)
      ).toHaveProperty("failure.reason", "Invalid CBOR");
    })
);
