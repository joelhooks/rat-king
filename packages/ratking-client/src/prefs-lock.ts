import { Context, Effect, Schema, Semaphore } from "effect";

export class PrefsEditReentered extends Schema.TaggedError<PrefsEditReentered>()(
  "PrefsEditReentered",
  {
    reason: Schema.String,
  }
) {}

const InsidePrefsEdit = Context.Reference<boolean>(
  "ratking-client/InsidePrefsEdit",
  { defaultValue: () => false }
);

const prefsLock = Semaphore.makeUnsafe(1);

export const withPrefsLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* guardedEdit() {
    if (yield* InsidePrefsEdit) {
      return yield* new PrefsEditReentered({
        reason:
          "A preferences edit ran inside another; the single-permit lock would deadlock",
      });
    }

    return yield* prefsLock
      .withPermits(1)(effect)
      .pipe(Effect.provideService(InsidePrefsEdit, true));
  });
