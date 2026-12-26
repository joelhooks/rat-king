/* oxlint-disable typescript/promise-function-async -- The fetch call returns the Promise that Effect waits for. */
import { Effect, Equal, Stream } from "effect";
import { flow } from "effect/Function";

import {
  watch,
  WebSocketPort,
} from "../../../../packages/mailbox-client/src/watch.ts";
import { identity } from "../../../../packages/mailbox-client/test/identity.ts";
import { PING_INTERVAL_MS } from "../../src/socket.ts";
import { assert, clock, lineTo, realFor } from "./subscribe-ping-mailbox.ts";
import type { FixtureBindings } from "./subscribe-ping-mailbox.ts";

export { AuthTokens, Issuer } from "../../src/worker.ts";

export { Mailbox } from "./subscribe-ping-mailbox.ts";

const readerHears = Effect.fn("Test.readerHears")(function* readerHears(
  bindings: FixtureBindings
) {
  Date.now = () => clock.at;

  const recipient = yield* identity("did:web:recipient.example.invalid");

  const real = yield* realFor(
    bindings,
    recipient,
    yield* identity("did:web:sender.example.invalid")
  );

  yield* real.letter;

  const asked: number[] = [];
  const lease = yield* real.acquire;
  let announced = true;
  let pongs = 0;

  const wait = (what: string, done: () => boolean) =>
    Effect.sleep("5 millis").pipe(
      Effect.repeat({ until: () => Effect.sync(done) }),
      Effect.timeoutOrElse({
        duration: "20 seconds",
        orElse: () =>
          assert(false, `${what}: ${pongs} pongs, asked ${asked.join(", ")}`),
      })
    );

  yield* watch(
    {
      documents: [],
      endpoint: "https://mail.example.invalid",
      identity: recipient,
      serviceDid: bindings.SERVICE_DID,
    },
    (afterSeq) =>
      real.newest.pipe(
        Effect.map((throughSeq) => {
          asked.push(afterSeq);

          return { events: [], throughSeq };
        })
      ),
    0,
    lease,
    () => Effect.die("The line must not break"),
    "1 second",
    {
      ask: Effect.never,
      missed: () => Effect.void,
      silent: () => Effect.die("The mailbox must answer"),
      unannounced: () => Effect.void,
    }
  ).pipe(
    Stream.runDrain,
    Effect.provideService(
      WebSocketPort,
      lineTo(bindings, ({ $type }) => {
        if ($type === "sh.mschf.ratking.mailbox.subscribe#pong") {
          clock.at += 2 * PING_INTERVAL_MS;
          pongs += 1;

          return true;
        }

        return announced;
      })
    ),
    Effect.forkScoped
  );

  const before = yield* real.newest;

  yield* wait("Two pings", () => pongs === 2);
  yield* assert(
    Equal.equals([...asked], [0]),
    `A quiet reader asked after ${asked.join(", ")}`
  );
  announced = false;
  yield* real.letter;
  yield* wait("The unannounced letter", () => asked.length === 2);
  yield* assert(
    Equal.equals([...asked], [0, before]) && pongs === 3,
    `The next ping should find the letter: ${pongs} pongs, asked ${asked.join(", ")}, newest before the letter ${before}`
  );
});

export default {
  test: flow(
    (...[, bindings]: readonly [controller: unknown, env: FixtureBindings]) =>
      readerHears(bindings),
    Effect.scoped,
    Effect.runPromise
  ),
};
