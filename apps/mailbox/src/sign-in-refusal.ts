import type { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import { Cause, Effect, Option } from "effect";

import { unavailableCause } from "./failure.ts";
import { socketCodes } from "./socket.ts";

const CAUSE_LENGTH = 200;

export const SLOW_CHECK = "the check took longer than 5 seconds";

interface SignInRefusal {
  readonly code: number;
  readonly reason: string;
}

export const refuseSignIn = (
  state: "awaitingAuth" | "authenticating" | "authenticated" | "closed",
  refusal: Effect.Effect<SignInRefusal>,
  close: (refusal: SignInRefusal) => void
) =>
  state === "closed"
    ? Effect.void
    : refusal.pipe(
        Effect.flatMap((refused) =>
          Effect.sync(() => {
            close(refused);
          })
        )
      );

export const uncheckedSignIn = (
  method: string,
  cause: string
): Effect.Effect<SignInRefusal> =>
  Effect.logWarning("Mailbox could not check a sign-in").pipe(
    Effect.annotateLogs({ cause: cause.slice(0, CAUSE_LENGTH), method }),
    Effect.as({ code: socketCodes.unavailable, reason: "Try again later" })
  );

export const signInRefusal = (
  method: string,
  cause: Cause.Cause<XrpcFailure>
): Effect.Effect<SignInRefusal> =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => uncheckedSignIn(method, Cause.pretty(cause)),
    onSome: (error) =>
      error.status >= 500
        ? uncheckedSignIn(method, unavailableCause(error))
        : Effect.succeed({
            code:
              error.error === "LeaseMismatch"
                ? socketCodes.stale
                : socketCodes.auth,
            reason: "Authentication refused",
          }),
  });
