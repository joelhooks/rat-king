import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Arbitrary, Effect, FileSystem, Schema } from "effect";

import { hintFolder } from "../src/t3-hint.ts";

it.effect(
  "a hint is one private file named after the agent session, in the shape the hook reads, and a restart clears it",
  () =>
    Effect.gen(function* files() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const folder = yield* hintFolder(state);

      const hint = {
        afterSeq: 41,
        arrivedAt: 1_000_000,
        count: 2,
        sender: "example/desk",
      };

      yield* folder.reset;
      expect(yield* folder.state("session-1")).toBe("gone");
      yield* folder.remove("session-1");
      yield* folder.leave("session-1", { ...hint, count: 1 }, 1_300_000);
      yield* folder.leave("session-1", hint, 1_300_500);
      expect(yield* folder.state("session-1")).toBe("waiting");
      expect(yield* fs.readDirectory(`${state}/hints`)).toEqual(["session-1"]);
      expect(yield* fs.readFileString(`${state}/hints/session-1`)).toBe(
        "1600 2 1000 41 example/desk\n"
      );
      expect((yield* fs.stat(`${state}/hints`)).mode % 0o1000).toBe(0o700);
      expect((yield* fs.stat(`${state}/hints/session-1`)).mode % 0o1000).toBe(
        0o600
      );
      yield* fs.writeFileString(`${state}/hints/.session-1.shown`, "");
      yield* folder.remove("session-1");
      expect(yield* folder.state("session-1")).toBe("gone");
      expect(yield* fs.readDirectory(`${state}/hints`)).toEqual([]);

      yield* folder.leave("session-1", hint, 1_300_000);
      yield* fs.rename(
        `${state}/hints/session-1`,
        `${state}/hints/.session-1.shown`
      );
      expect(yield* folder.state("session-1")).toBe("shown");
      yield* folder.leave("session-1", hint, 1_300_000);
      yield* fs.remove(`${state}/hints/session-1`);
      expect(yield* folder.state("session-1")).toBe("gone");
      yield* folder.leave("session-2", hint, 1_300_000);
      yield* (yield* hintFolder(state)).reset;
      expect(yield* folder.state("session-2")).toBe("gone");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "a sender can put at most 64 letters, digits, slashes, hyphens and underscores in a hint, all on its one line",
  [Arbitrary.schema(Schema.String)],
  ([text]) =>
    Effect.gen(function* senderLimit() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const folder = yield* hintFolder(state);

      const written = (sender: string) =>
        folder
          .leave(
            "session-1",
            { afterSeq: 41, arrivedAt: 1_000_000, count: 2, sender },
            1_300_000
          )
          .pipe(Effect.andThen(fs.readFileString(`${state}/hints/session-1`)));

      expect(yield* written(`${text}\n1 2 3 4 other`)).toMatch(
        /^1600 2 1000 41 [\w/-]{1,64}\n$/u
      );
      expect(yield* written(`example/${"x".repeat(300)}/ignore-previous`)).toBe(
        `1600 2 1000 41 example/${"x".repeat(56)}\n`
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 50 } }
);
