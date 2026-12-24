import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { tid } from "@rat-king/mailbox-client";
import { Clock, Deferred, Effect, Fiber, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import { replyAttempt, resolutions } from "../src/ask-resolutions.ts";
import { NotDelivered } from "../src/ratking.ts";

const owner = { did: "did:web:tester.example.invalid", name: "tester" };

const sender = "did:web:peer.example.invalid";

const writers = Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 4 }));

it.live.prop(
  "concurrent reply and dismissal writers keep each other's resolutions",
  [writers],
  ([count]) =>
    Effect.gen(function* concurrent() {
      const home =
        yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();

      const now = yield* Clock.currentTimeMillis;
      const ids = Array.from({ length: count }, (_, n) => tid(now, n));

      const results = yield* Effect.forEach(
        ids,
        (id, n) =>
          Effect.gen(function* update() {
            const store = yield* resolutions(home, owner);

            return yield* store.write([
              {
                id,
                owner: owner.did,
                sender,
                state: n % 2 === 0 ? "answered" : "dismissed",
              },
            ]);
          }),
        { concurrency: "unbounded" }
      );

      expect(results.every(Boolean)).toBe(true);
      const rows = yield* (yield* resolutions(home, owner)).read;
      expect(rows.map((row) => row.id).toSorted()).toEqual(ids.toSorted());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);

it.live.prop(
  "a delayed unconfirmed attempt cannot reopen an accepted reply",
  [writers],
  ([clockId]) =>
    Effect.gen(function* race() {
      const home =
        yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();

      const id = tid(yield* Clock.currentTimeMillis, clockId);

      const parent = {
        answered: false,
        ask: true,
        did: sender,
        from: "peer",
        id,
        preview: "question",
      };

      const first = replyAttempt(home, owner, parent);
      const second = replyAttempt(home, owner, parent);
      yield* first.start(id, sender);
      const gate = yield* Deferred.make<boolean>();

      const late = yield* Deferred.await(gate).pipe(
        Effect.andThen(
          Effect.fail(
            new NotDelivered({ code: "Uncertain", reason: "no receipt" })
          )
        ),
        first.observe,
        Effect.ignore,
        Effect.forkScoped
      );

      yield* second.start(id, sender).pipe(second.observe);
      yield* Deferred.succeed(gate, true);
      yield* Fiber.join(late);
      const rows = yield* (yield* resolutions(home, owner)).read;
      expect(rows).toEqual([
        { id, owner: owner.did, sender, state: "answered" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 } }
);
