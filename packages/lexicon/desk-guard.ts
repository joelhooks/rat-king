import { Effect, Schema } from "effect";

/* oxlint-disable typescript/promise-function-async -- WebCrypto digest is a lazy Promise boundary for Effect.promise. */

const loneSurrogate = /\p{Surrogate}/u;

export class SpecificsIllFormed extends Schema.TaggedError<SpecificsIllFormed>()(
  "SpecificsIllFormed",
  { reason: Schema.String }
) {}

export const specificsHash = Effect.fn("Desk.specificsHash")(
  function* specificsHash(specifics: string) {
    if (loneSurrogate.test(specifics)) {
      return yield* new SpecificsIllFormed({
        reason:
          "guard.specifics holds a lone UTF-16 surrogate; UTF-8 encoding would replace it with U+FFFD, so distinct specifics could share a hash. Fix the text before hashing.",
      });
    }

    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(specifics.normalize("NFC"))
      )
    );

    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0")
    ).join("");
  }
);
