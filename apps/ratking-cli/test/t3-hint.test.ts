import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";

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
