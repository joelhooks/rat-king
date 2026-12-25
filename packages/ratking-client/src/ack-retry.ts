import * as Deadline from "@rat-king/mailbox-client/deadline";
import { Effect, Random } from "effect";
import type { Scope } from "effect";

export const ACK_RETRY_LIMIT = 256;

export const ACK_LAST_TRY_MS = 500;

const FIRST_WAIT_MS = 1000;

const LONGEST_WAIT_MS = 60_000;

export const ackRetryWait = (round: number) =>
  Random.nextBetween(0.5, 1.5).pipe(
    Effect.map(
      (spread) => spread * Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** round)
    )
  );

export const ackRetry = (scope: Scope.Scope, limit = ACK_RETRY_LIMIT) => {
  const waiting = new Map<string, Effect.Effect<boolean>>();
  let running = false;
  let lease = 0;

  const pass = Effect.gen(function* tryWaiting() {
    const batch = [...waiting];
    let progress = false;

    for (const [id, attempt] of batch) {
      if (waiting.get(id) === attempt) {
        const done = yield* attempt;

        if (waiting.get(id) === attempt) {
          waiting.delete(id);

          if (!done) {
            waiting.set(id, attempt);
          }
        }

        if (!done) {
          return progress;
        }

        progress = true;
      }
    }

    return progress;
  });

  const timer = Effect.fn("AckRetry.timer")(
    function* retryTimer(started: number) {
      let round = 0;

      while (waiting.size > 0) {
        yield* Effect.sleep(yield* ackRetryWait(round));

        if (lease !== started) {
          return;
        }

        round = (yield* pass) ? 0 : round + 1;

        if (lease !== started) {
          return;
        }
      }

      running = false;
    },
    Effect.provideService(Deadline.Deadline, Number.POSITIVE_INFINITY)
  );

  return {
    add: (id: string, attempt: Effect.Effect<boolean>) =>
      Effect.suspend(() => {
        if (!waiting.has(id) && waiting.size >= limit) {
          return Effect.succeed(false);
        }

        waiting.set(id, attempt);

        if (running) {
          return Effect.succeed(true);
        }

        running = true;

        return timer(lease).pipe(Effect.forkIn(scope), Effect.as(true));
      }),
    clear: () => {
      waiting.clear();
      lease += 1;
      running = false;
    },
    lastTry: pass.pipe(Deadline.timeout(ACK_LAST_TRY_MS), Effect.ignore),
  };
};
