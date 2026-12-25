// @effect-diagnostics asyncFunction:off -- Each caller resumes on its own native promise, so the provider sees that caller's event context.
/* oxlint-disable eslint/no-await-in-loop -- A caller rechecks the line each time the transaction ahead ends. */
import { Effect, Option } from "effect";
import type { Duration } from "effect";
import { constTrue } from "effect/Function";

import { failure } from "./failure.ts";

interface Turn {
  readonly done: Promise<unknown>;
  readonly unanswered: () => boolean;
}

export const oneAtATime = (limit: Duration.Input) => {
  let current: Turn | undefined;
  let abandoned = false;

  return async <Tx, A>(
    transact: (operation: (tx: Tx) => Promise<A>) => Promise<A>,
    operation: (tx: Tx) => Promise<A>
  ): Promise<A> => {
    while (current !== undefined) {
      const ahead = current;

      const open = Symbol("open");

      const [first] = await Promise.allSettled([
        Promise.race([ahead.done, Promise.resolve(open)]),
      ]);

      const lost =
        first.status === "fulfilled" &&
        first.value === open &&
        (await Effect.runPromise(
          Effect.promise(
            async () => await Promise.allSettled([ahead.done])
          ).pipe(
            Effect.map(
              ([outcome]) => outcome.status === "rejected" && ahead.unanswered()
            ),
            Effect.timeoutOption(limit),
            Effect.map(Option.getOrElse(constTrue))
          )
        ));

      if (current === ahead) {
        current = undefined;
      }

      if (lost) {
        throw failure("MailboxUnavailable", 503);
      }
    }

    if (abandoned) {
      throw failure("MailboxUnavailable", 503);
    }

    let unanswered = false;
    let running = false;

    const attempt = async () => {
      try {
        return await transact(async (tx) => {
          unanswered = true;
          running = true;

          try {
            return await operation(tx);
          } catch (error) {
            unanswered = false;
            throw error;
          } finally {
            running = false;
            abandoned = false;
          }
        });
      } catch (error) {
        abandoned = running;
        throw error;
      }
    };

    const done = attempt();

    current = { done, unanswered: () => unanswered };

    return await done;
  };
};
