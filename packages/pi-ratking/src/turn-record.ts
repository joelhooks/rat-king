import type { TurnValue } from "@rat-king/lexicon/turns";
import { Turn } from "@rat-king/lexicon/turns";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import { Settings } from "@rat-king/ratking-client/config";
import type { SessionFacts } from "@rat-king/ratking-client/identity";
import { LexiconRecord } from "@rat-king/ratking-client/payload";
import { RatKing } from "@rat-king/ratking-client/ratking";
import { Clock, DateTime, Effect, Option, Schema } from "effect";

import type { TurnOutcome } from "./turn-outcome.ts";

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
  let held: TurnOutcome | undefined;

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

      return emit(outcome.state, n, outcome);
    });

  return {
    approval: () =>
      emit("blocked", n, { reason: "Pi is waiting for approval" }),
    done,
    ended: (outcome: TurnOutcome) =>
      Effect.suspend(() => {
        if (outcome.state === "done") {
          return done(outcome);
        }

        held = outcome;

        return Effect.void;
      }),
    holding: () => held !== undefined,
    idle: () =>
      Effect.gen(function* idle() {
        if (!announced) {
          announced = true;

          if (open) {
            yield* emit("working", n);
          } else if (n > initial) {
            yield* emit(last.state, n, last);
          } else {
            yield* emit("idle", n);
          }
        }
      }),
    settled: (aborted: boolean) =>
      Effect.suspend(() =>
        held === undefined
          ? Effect.void
          : done(aborted ? { state: "done", stopReason: "aborted" } : held)
      ),
    waitForReply: <A, E, R>(reply: Effect.Effect<A, E, R>) =>
      emit("blocked", n, { reason: "Pi is waiting for an ask reply" }).pipe(
        Effect.andThen(reply),
        Effect.ensuring(emit("working", n))
      ),
    working: () =>
      Effect.gen(function* working() {
        if (held !== undefined) {
          held = undefined;

          return;
        }

        n += 1;
        open = true;
        remember?.(n);
        yield* emit("working", n);
      }),
  };
};

export type TurnReporter = ReturnType<typeof turnReporter>;
