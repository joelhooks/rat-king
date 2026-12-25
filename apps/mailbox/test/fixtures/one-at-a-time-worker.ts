// @effect-diagnostics asyncFunction:off -- The fixture stands in for the provider's Promise interface.
/* oxlint-disable typescript/promise-function-async -- Workerd fixture RPC adapters. */
import { Effect, Result } from "effect";
import { flow } from "effect/Function";

import type { Bindings } from "../../src/bindings.ts";
import { MailboxStore } from "../../src/store.ts";
import { Mailbox as LiveMailbox } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export { AuthTokens, Issuer } from "../../src/worker.ts";

const by = "did:web:reader.example.invalid";

const write = (name: string, fails = false) =>
  MailboxStore.use((store) =>
    store.standingTransaction(1, (tx) => {
      tx.setRetirement({ by, name, retiredAt: 1 });

      if (fails) {
        throw new TestFailure({ message: "The operation threw" });
      }
    })
  ).pipe(Effect.result, Effect.map(Result.isSuccess));

export class Mailbox extends LiveMailbox {
  constructor(ctx: DurableObjectState, bindings: Bindings) {
    const { storage } = ctx;
    const provider = storage.transaction.bind(storage);
    const setAlarm = storage.setAlarm.bind(storage);
    let open = false;

    const transaction: typeof provider = async (operation) => {
      if (open) {
        throw new TestFailure({
          message: "A transaction started while another was open",
        });
      }

      open = true;

      try {
        return await provider(operation);
      } finally {
        open = false;
      }
    };

    const alarmOutside: typeof setAlarm = async (at) => {
      if (open) {
        throw new TestFailure({
          message: "An alarm was set outside the open transaction",
        });
      }

      await setAlarm(at);
    };

    Object.defineProperty(storage, "transaction", { value: transaction });
    Object.defineProperty(storage, "setAlarm", { value: alarmOutside });
    super(ctx, bindings);
  }

  startTogether() {
    return Effect.runPromise(
      Effect.all([write("first"), write("second", true), write("third")], {
        concurrency: "unbounded",
      }).pipe(Effect.provide(this.store))
    );
  }

  async savedAndArmed() {
    const retirement = await this.retirement();

    return {
      armed: (await this.ctx.storage.getAlarm()) !== null,
      retirement: String(retirement),
    };
  }
}

export default {
  test: flow(
    Effect.fn("Fixture.oneAtATime")(function* startTogether(
      ...[, env]: readonly [
        unknown,
        { readonly MAILBOX: DurableObjectNamespace<Mailbox> },
      ]
    ) {
      const cell = env.MAILBOX.getByName("did:web:together.example.invalid");
      const outcomes = yield* Effect.promise(() => cell.startTogether());

      const { armed, retirement } = yield* Effect.promise(() =>
        cell.savedAndArmed()
      );

      if (
        JSON.stringify(outcomes) !== "[true,false,true]" ||
        !armed ||
        !retirement.includes('"third"')
      ) {
        return yield* new TestFailure({
          message: `Overlapping writes: ${JSON.stringify({ armed, outcomes, retirement })}`,
        });
      }

      return null;
    }),
    Effect.runPromise
  ),
};
