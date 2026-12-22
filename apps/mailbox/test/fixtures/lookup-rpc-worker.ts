/* oxlint-disable typescript/promise-function-async -- Workerd owns the RPC promises. */
import { Effect } from "effect";
import { flow } from "effect/Function";

import type { Bindings } from "../../src/bindings.ts";
import { withLookupBindings } from "../../src/peer-lookup-dispatch.ts";
import { newLookupTrace } from "../../src/peer-lookup-evidence.ts";
import { TestFailure } from "../celld.ts";

export { AuthTokens, Issuer, Mailbox } from "../../src/worker.ts";

export default {
  test: flow(
    Effect.fn("Test.lookupRpc")(function* lookupRpc(
      ...[, bindings]: readonly [unknown, Bindings]
    ) {
      const candidate = "did:web:reader.example.invalid";
      const trace = newLookupTrace();

      const env = withLookupBindings(
        bindings,
        () => ({ candidate, trace }),
        () => true
      );

      const direct = yield* Effect.promise(() =>
        bindings.MAILBOX.getByName(candidate).publicAttentionStatus()
      );

      const observed = yield* Effect.promise(() =>
        env.MAILBOX.getByName(candidate).publicAttentionStatus()
      );

      if (
        observed !== direct ||
        trace.otherDispatch !== "attempted" ||
        trace.reachMissing
      ) {
        return yield* new TestFailure({
          message: "Observed status must match direct RPC and record dispatch",
        });
      }

      return yield* Effect.void;
    }),
    Effect.runPromise
  ),
};
