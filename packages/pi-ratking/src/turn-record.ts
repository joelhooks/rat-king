import type { TurnValue } from "@rat-king/lexicon/turns";
import { Turn } from "@rat-king/lexicon/turns";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import { Settings } from "@rat-king/ratking-client/config";
import type { SessionFacts } from "@rat-king/ratking-client/identity";
import { LexiconRecord } from "@rat-king/ratking-client/payload";
import { RatKing } from "@rat-king/ratking-client/ratking";
import { Clock, DateTime, Duration, Effect, Option, Schema } from "effect";

import type { TurnEndings, TurnOutcome } from "./turn-outcome.ts";

interface Held {
  readonly outcome: TurnOutcome;
  readonly stopped: boolean;
}

export const STOP_GRACE = Duration.seconds(2);

export const turnReporter = (
  facts: SessionFacts,
  initial = 0,
  remember?: (n: number) => void
) => {
  let n = initial;
  let lastAt = -1;
  let announced = false;
  let open = false;
  let last: TurnOutcome = { state: "done", stopReason: "stop" };
  let held: Held | undefined;
  let missed: { readonly n: number; readonly outcome: TurnOutcome } | undefined;

  const emit = Effect.fn("RatKing.emitTurn")(
    function* emit(
      state: TurnValue["state"],
      turnNumber: number,
      detail?: Pick<TurnValue, "reason" | "stopReason">
    ) {
      const settings = yield* Settings;

      if (settings.turnRecords !== true) {
        return;
      }

      const owner = facts.owner ?? Option.none<string>();

      if (Option.isNone(owner)) {
        return;
      }

      const ratking = yield* RatKing;
      const status = yield* ratking.status;

      if (
        Option.isNone(status.self) ||
        owner.value === status.self.value.name
      ) {
        return;
      }

      const clock = yield* Clock.currentTimeMillis;
      const now = Math.max(clock, lastAt + 1);
      lastAt = now;

      const record = yield* Schema.decodeUnknownEffect(Turn)({
        $type: "sh.mschf.agentgraph.turn",
        agent: status.self.value.name,
        at: DateTime.formatIso(DateTime.makeUnsafe(now)),
        session: facts.session,
        state,
        turnId: `${facts.session}:${turnNumber}`,
        version: "0.1",
        ...detail,
      });

      const json = yield* Schema.decodeUnknownEffect(LexiconRecord)(record);
      yield* ratking.send(owner.value, json);
    },
    (effect) =>
      effect.pipe(
        Deadline.timeout("10 seconds"),
        Effect.catchCause((cause) =>
          Effect.logWarning("Rat King turn record failed", cause)
        )
      )
  );

  const done = (outcome: TurnOutcome) =>
    Effect.suspend(() => {
      held = undefined;
      open = false;
      last = outcome;

      if (!announced && outcome.state === "blocked") {
        missed = { n, outcome };
      }

      return emit(outcome.state, n, outcome);
    });

  const begin = Effect.suspend(() => {
    n += 1;
    open = true;
    remember?.(n);

    return emit("working", n);
  });

  const flush = (turn: Held) =>
    done(
      turn.stopped ? { state: "done", stopReason: "aborted" } : turn.outcome
    );

  return {
    approval: () =>
      emit("blocked", n, { reason: "Pi is waiting for approval" }),
    done,
    ended: ({ earlier, last: outcome }: TurnEndings) =>
      Effect.gen(function* ended() {
        for (const failure of earlier) {
          yield* done(failure);
          yield* begin;
        }

        if (outcome.state === "done") {
          yield* done(outcome);
        } else {
          held = { outcome, stopped: false };
        }
      }),
    holding: () => held !== undefined,
    idle: () =>
      Effect.gen(function* idle() {
        if (!announced) {
          announced = true;

          if (missed !== undefined && missed.n !== n) {
            yield* emit(missed.outcome.state, missed.n, missed.outcome);
          }

          if (open) {
            yield* emit("working", n);
          } else if (n > initial) {
            yield* emit(last.state, n, last);
          } else {
            yield* emit("idle", n);
          }
        }
      }),
    quit: () =>
      Effect.suspend(() =>
        held === undefined ? Effect.void : done(held.outcome)
      ),
    release: () =>
      Effect.suspend(() => {
        const stopped = held;

        return Effect.suspend(() =>
          stopped !== undefined && held === stopped
            ? flush(stopped)
            : Effect.void
        ).pipe(Effect.delay(STOP_GRACE));
      }),
    settled: (aborted: boolean) =>
      Effect.suspend(() => {
        if (held === undefined) {
          return Effect.void;
        }

        if (aborted) {
          held = { ...held, stopped: true };

          return Effect.void;
        }

        return flush(held);
      }),
    waitForReply: <A, E, R>(reply: Effect.Effect<A, E, R>) =>
      emit("blocked", n, { reason: "Pi is waiting for an ask reply" }).pipe(
        Effect.andThen(reply),
        Effect.ensuring(emit("working", n))
      ),
    working: (recovery = false) =>
      Effect.gen(function* working() {
        if (held !== undefined) {
          if (recovery && !held.stopped) {
            held = undefined;

            return;
          }

          yield* flush(held);
        }

        yield* begin;
      }),
  };
};

export type TurnReporter = ReturnType<typeof turnReporter>;
