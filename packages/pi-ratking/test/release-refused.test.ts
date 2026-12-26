import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import { Deferred, Effect, Fiber, Layer, Option } from "effect";
import { expect } from "vitest";

import { ackMailbox } from "./failed-ack-fixture.ts";
import { startReader } from "./successor-fixture.ts";
import { within } from "./watched-clock.ts";

const facts = {
  alive: () => false,
  env: Option.some("tester"),
  pane: Option.none(),
  pid: 1,
  session: "release-refused",
};

it.live.each([true, false])(
  "a T3 or MCP reader whose lease the mailbox didn't take back at first gives it back again, so the next reader for that seat can start at once (T3 relay: %s)",
  (relay) =>
    Effect.gen(function* prove() {
      const box = yield* ackMailbox();
      const context = yield* Layer.build(box.layer);

      const { inbox, king } = yield* Effect.all({
        inbox: Inbox,
        king: RatKing,
      }).pipe(Effect.provideContext(context));

      yield* king
        .run({ ...facts, reads: false }, () => Effect.void)
        .pipe(Effect.provideContext(context));

      const follow = Effect.fnUntraced(function* follow(session: string) {
        const ready = yield* Deferred.make<boolean>();

        const options = {
          ready: Deferred.succeed(ready, true).pipe(Effect.asVoid),
          retrying: Effect.void,
          session,
        };

        const fiber = yield* inbox
          .follow(
            () => Effect.void,
            relay ? { ...options, reader: "t3-relay" } : options
          )
          .pipe(Effect.provideContext(context), Effect.forkScoped);

        yield* within("the reader to be ready", Deferred.await(ready));

        return fiber;
      });

      const first = yield* follow("one");

      box.failRelease(1);
      yield* within("the reader to stop", Fiber.interrupt(first));

      expect(box.releases()).toBe(2);
      yield* follow("two");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live("quitting Pi doesn't wait for a second try", () =>
  Effect.gen(function* prove() {
    const box = yield* ackMailbox();
    const pi = yield* startReader(box.layer, facts);

    yield* within("the reader to go live", pi.live);
    box.failRelease(1);
    yield* within("Pi to stop", pi.stop);

    expect(box.releases()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
