import type { RatKing } from "@rat-king/ratking-client/ratking";
import { Effect, Match, Option, Schema } from "effect";

export class SuccessorCheckError extends Schema.TaggedError<SuccessorCheckError>()(
  "SuccessorCheckError",
  {
    kind: Schema.Literals([
      "no-identity",
      "unknown",
      "retired",
      "self",
      "unavailable",
    ]),
    name: Schema.String,
    reason: Schema.String,
  }
) {}

export interface CheckedSuccessor {
  readonly name: string;
  readonly aliases: readonly string[];
}

type RatKingLookup = Pick<typeof RatKing.Service, "lookup" | "status">;

export const checkSuccessor = (
  ratking: RatKingLookup,
  wanted: string
): Effect.Effect<CheckedSuccessor, SuccessorCheckError> =>
  Effect.gen(function* findSuccessor() {
    const entry = yield* ratking.lookup(wanted).pipe(
      Effect.mapError(
        (error) =>
          new SuccessorCheckError({
            kind: Match.value(error.code).pipe(
              Match.when("NoIdentity", () => "no-identity" as const),
              Match.when("UnknownName", () => "unknown" as const),
              Match.when("Retired", () => "retired" as const),
              Match.when("Self", () => "self" as const),
              Match.orElse(() => "unavailable" as const)
            ),
            name: wanted,
            reason: error.reason,
          })
      )
    );

    const status = yield* ratking.status;

    if (Option.exists(status.self, (own) => own.name === entry.name)) {
      return yield* new SuccessorCheckError({
        kind: "self",
        name: wanted,
        reason: "a name cannot succeed itself",
      });
    }

    return { aliases: entry.aliases, name: entry.name };
  });
