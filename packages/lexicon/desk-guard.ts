import { Effect } from "effect";

/* oxlint-disable typescript/promise-function-async -- WebCrypto digest is a lazy Promise boundary for Effect.promise. */

export const specificsHash = Effect.fn("Desk.specificsHash")(
  function* specificsHash(specifics: string) {
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(specifics))
    );

    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0")
    ).join("");
  }
);
