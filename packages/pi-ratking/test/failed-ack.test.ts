import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { ACK_RETRY_LIMIT } from "@rat-king/ratking-client/ack-retry";
import {
  Clock,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Random,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { ackMailbox } from "./failed-ack-fixture.ts";
import { startReader } from "./successor-fixture.ts";
import {
  eventually,
  pinnedRandom,
  watchingSleeps,
  within,
} from "./watched-clock.ts";

const facts = {
  alive: () => false,
  env: Option.some("tester"),
  pane: Option.none<string>(),
  pid: 1,
  session: "first",
};

const WAITS = [900, 1800, 3600, 7200, 14_400, 28_800];

const settle = TestClock.withLive(Effect.sleep("20 millis"));

const open = Effect.fn("Test.openAckReader")(function* open(
  box: Effect.Success<ReturnType<typeof ackMailbox>>,
  session: string
) {
  let drained = false;

  const reader = yield* startReader(
    box.layer.pipe(
      Layer.provideMerge(Layer.succeed(Random.Random, pinnedRandom))
    ),
    { ...facts, pid: session === "first" ? 1 : 2, session },
    (value) => {
      drained = value;
    }
  );

  yield* within(`the ${session} reader to go live`, reader.live);

  return {
    ...reader,
    drained: () => drained,
    openAsks: reader.king.pending.pipe(
      Effect.map((entries) =>
        entries.flatMap(({ id, outbound }) =>
          outbound === undefined ? [] : [id]
        )
      )
    ),
    show: within(
      "the next message to be shown",
      Queue.take(reader.deliveries)
    ).pipe(
      Effect.tap(({ ack }) =>
        ack.pipe(Effect.provideService(Random.Random, pinnedRandom))
      ),
      Effect.map(({ inbound }) => inbound.id)
    ),
  };
});

it.effect.prop(
  "mail Pi has shown but couldn't acknowledge is acknowledged again after a wait that starts at about a second and doubles, is never shown again, holds up nothing, and only then counts as read and closes its ask",
  {
    failures: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 1 })),
    fault: Schema.Literals(["busy", "drop", "limit"]),
  },
  ({ failures, fault }) =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* retries() {
        const box = yield* ackMailbox();
        const pi = yield* open(box, "first");

        const asked = yield* pi.king.ask("peer", "question", undefined, {
          wait: false,
        });

        const answer = yield* box.add("peer", {
          kind: "reply",
          replyTo: asked.delivered.id,
        });

        const tries = () => box.attempts.filter(({ id }) => id === answer);

        box.fail((id) =>
          id === answer && tries().length <= failures ? fault : "none"
        );
        expect(yield* pi.show).toBe(answer);

        const later = yield* box.add("other");
        expect(yield* pi.show).toBe(later);
        expect(box.acked).toEqual([later]);
        expect(pi.drained()).toBe(false);
        expect(yield* pi.openAsks).toEqual([asked.delivered.id]);

        const waited: number[] = [];

        while (waited.length < failures) {
          const wait = yield* sleeping(...WAITS);

          expect(tries()).toHaveLength(waited.length + 1);
          waited.push(wait);
          yield* TestClock.adjust(`${wait + 1} millis`);
        }

        yield* eventually("the inbox to count as empty", pi.drained);

        expect(box.acked).toEqual([later, answer]);
        expect(yield* pi.openAsks).toEqual([]);

        expect(tries()).toHaveLength(failures + 1);
        expect(waited).toEqual(WAITS.slice(0, failures));

        yield* TestClock.adjust("5 minutes");
        yield* settle;
        expect(tries()).toHaveLength(failures + 1);
        expect(yield* Queue.size(pi.deliveries)).toBe(0);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 60_000 }
);

it.effect.prop(
  "after a restart, mail that was shown but never acknowledged is acknowledged without being shown, and closes the ask only when the person asked is the one who answered",
  { honest: Schema.Boolean },
  ({ honest }) =>
    Effect.gen(function* restart() {
      const box = yield* ackMailbox();
      const first = yield* open(box, "first");

      const asked = yield* first.king.ask("peer", "question", undefined, {
        wait: false,
      });

      const answer = yield* box.add(honest ? "peer" : "other", {
        kind: "reply",
        replyTo: asked.delivered.id,
      });

      box.fail(() => "busy");
      expect(yield* first.show).toBe(answer);
      yield* first.stop;
      expect(box.acked).toEqual([]);

      box.fail(() => "none");
      yield* box.redeliver;
      const second = yield* open(box, "second");
      yield* eventually(
        "the second reader's inbox to count as empty",
        second.drained
      );

      expect(box.acked).toEqual([answer]);
      expect(yield* Queue.size(second.deliveries)).toBe(0);
      expect(yield* second.openAsks).toEqual(
        honest ? [] : [asked.delivered.id]
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);

it.effect(
  "an acknowledgement the server refuses for good isn't tried again and doesn't keep the inbox from counting as empty",
  () =>
    Effect.gen(function* refused() {
      const box = yield* ackMailbox();
      const pi = yield* open(box, "first");
      box.fail(() => "refuse");
      const id = yield* box.add("peer");
      expect(yield* pi.show).toBe(id);
      yield* eventually("the inbox to count as empty", pi.drained);
      yield* TestClock.adjust("10 minutes");
      yield* settle;
      expect(box.attempts).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "past the retry list's limit, an acknowledgement waits for the next lease: Pi still counts its inbox as empty, and the message isn't shown again",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* overflow() {
        const box = yield* ackMailbox();
        const pi = yield* open(box, "first");
        box.fail(() => "busy");

        const shown: string[] = [];

        while (shown.length <= ACK_RETRY_LIMIT) {
          shown.push(yield* box.add("peer"));
          yield* pi.show;
        }

        expect(pi.drained()).toBe(false);
        box.fail(() => "none");
        yield* sleeping(...WAITS);
        yield* TestClock.adjust("1 second");
        yield* eventually("the inbox to count as empty", pi.drained);
        expect(box.acked.toSorted()).toEqual(
          shown.slice(0, ACK_RETRY_LIMIT).toSorted()
        );
        yield* pi.stop;

        yield* box.redeliver;
        const second = yield* open(box, "second");
        yield* eventually(
          "the second reader's inbox to count as empty",
          second.drained
        );
        expect(box.acked.toSorted()).toEqual(shown.toSorted());
        expect(yield* Queue.size(second.deliveries)).toBe(0);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect.prop(
  "quitting tries waiting acknowledgements once more and still gives up the lease within Pi's two seconds, even if the server never answers",
  { back: Schema.Boolean },
  ({ back }) =>
    Effect.gen(function* quit() {
      const box = yield* ackMailbox();
      const pi = yield* open(box, "first");
      box.fail(() => "busy");
      const id = yield* box.add("peer");
      expect(yield* pi.show).toBe(id);
      expect(box.attempts).toHaveLength(1);
      box.fail(() => (back ? "none" : "hang"));

      const started = yield* Clock.currentTimeMillis;
      const stopping = yield* Effect.forkScoped(pi.stop);
      yield* eventually(
        "the last try on quitting",
        () => box.attempts.length > 1
      );

      if (!back) {
        yield* TestClock.adjust("500 millis");
      }

      yield* within("the reader to stop", Fiber.join(stopping));
      expect((yield* Clock.currentTimeMillis) - started).toBe(back ? 0 : 500);
      expect(box.attempts).toHaveLength(2);
      expect(box.acked).toEqual(back ? [id] : []);
      expect(box.releases()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 }, timeout: 60_000 }
);
