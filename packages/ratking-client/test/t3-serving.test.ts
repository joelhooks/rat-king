import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, ConfigProvider, Effect, FileSystem, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { askGuidance, servingFolder } from "../src/t3-serving.ts";

it.effect.prop(
  "wake advice requires the exact seat and thread and expires two minutes after the last refresh",
  [Schema.Int.check(Schema.isBetween({ maximum: 29_999, minimum: 1 }))],
  ([gap]) =>
    Effect.gen(function* serving() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const state = `${home}/.local/state/ratking-t3-relay`;
      const folder = yield* servingFolder(state);
      const name = "sample/t3-12345678";
      const thread = "12345678-a";
      const seat = folder.seat(name, thread);
      const file = `${state}/serving/sample.t3-12345678.json`;
      const read = askGuidance(name, thread);
      yield* Effect.gen(function* observer() {
        expect(yield* read).toBeUndefined();
        yield* seat.refresh;
        const first = yield* fs.readFileString(file);
        expect(yield* read).toBeDefined();
        expect(yield* askGuidance(name)).toBeUndefined();
        expect(yield* askGuidance(name, `${thread}-other`)).toBeUndefined();
        yield* TestClock.adjust(gap);
        yield* seat.refresh;
        expect(yield* fs.readFileString(file)).toBe(first);
        yield* TestClock.adjust(30_000 - gap);
        yield* seat.refresh;
        yield* TestClock.adjust(119_999);
        expect(yield* read).toBeDefined();
        yield* TestClock.adjust(1);
        expect(yield* read).toBeUndefined();
        const at = yield* Clock.currentTimeMillis;

        for (const data of [
          "{",
          JSON.stringify({ at: at + 1, name, thread }),
          JSON.stringify({ at, name: "other", thread }),
          JSON.stringify({ at, name, thread: "other" }),
        ]) {
          yield* fs.writeFileString(file, data);
          expect(yield* read).toBeUndefined();
        }

        yield* seat.refresh;
        expect(yield* read).toBeDefined();
        yield* seat.clear;
        expect(yield* read).toBeUndefined();
        yield* seat.refresh;
        expect(yield* read).toBeDefined();
        yield* folder.reset;
        expect(yield* read).toBeUndefined();
        yield* fs.makeDirectory(file, { recursive: true });
        expect(yield* read).toBeUndefined();
        yield* TestClock.adjust(30_000);
        yield* seat.refresh;
        yield* seat.refresh;
        expect(yield* read).toBeUndefined();
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } }))
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);
