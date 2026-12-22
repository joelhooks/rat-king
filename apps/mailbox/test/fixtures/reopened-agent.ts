import { Effect, Exit, flow } from "effect";

import { Agent } from "../../src/hosted-worker.ts";

class ReopenedAgent extends Agent {
  attempt = () => Effect.exit(Effect.tryPromise(this.openStorage.bind(this)));
}

const refuse = flow(() => Effect.fail("Fixture refusal"), Effect.runPromise);

export const verifyReopen = (...args: ConstructorParameters<typeof Agent>) => {
  const [ctx] = args;
  const agent = new ReopenedAgent(...args);

  void ctx.blockConcurrencyWhile(
    flow(
      () =>
        Effect.gen(function* reopen() {
          Object.defineProperty(ctx.storage, "transaction", {
            configurable: true,
            value: refuse,
          });
          const refused = yield* agent.attempt();
          Reflect.deleteProperty(ctx.storage, "transaction");
          const opened = yield* agent.attempt();

          if (Exit.isSuccess(refused) || Exit.isFailure(opened)) {
            return yield* Effect.fail("Hosted storage did not reopen");
          }

          return yield* Effect.void;
        }),
      Effect.runPromise
    )
  );
};
