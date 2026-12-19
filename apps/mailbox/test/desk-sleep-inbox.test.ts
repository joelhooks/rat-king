import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Console, Effect, FileSystem, Schema } from "effect";
import { constVoid } from "effect/Function";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { AgentName } from "../../../packages/mailbox-client/src/payload.ts";
import {
  SLEEP_DROP_SUFFIX,
  writeSleepDrop,
} from "../../../packages/ratking-client/src/desk-wake.ts";
import {
  SLEEP_DROP_MAX_AGE_MS,
  readSleepDrops,
} from "../../../stacks/nest/alarm-desk-sleep.ts";

const now = 1_800_000_000_000;

const quiet = Effect.provideService(Console.Console, {
  ...console,
  log: constVoid,
});

it.effect.prop(
  "a drop written by the CLI is read once by the alarm, and a tampered or stale drop is never applied",
  [
    AgentName,
    Schema.Literals(["sleep", "release"]),
    Schema.Boolean,
    Schema.Literals(["intact", "mode", "renamed", "stale"]),
  ],
  ([name, action, canary, damage]) =>
    Effect.gen(function* test() {
      const fs = yield* FileSystem.FileSystem;
      const inbox = yield* fs.makeTempDirectoryScoped();

      const config = {
        alarmGid: process.getgid?.(),
        inbox: { operatorUid: process.getuid?.() ?? -1, path: inbox },
      };

      yield* TestClock.setTime(now);

      const drop = yield* writeSleepDrop(inbox, {
        action,
        name,
        ...(canary ? { canary: true as const } : undefined),
      });

      const file = `${inbox}/${drop.id}${SLEEP_DROP_SUFFIX}`;

      if (damage === "mode") {
        yield* fs.chmod(file, 0o644);
      }

      if (damage === "renamed") {
        yield* fs.rename(
          file,
          `${inbox}/${drop.id.slice(0, -1)}${drop.id.endsWith("a") ? "b" : "a"}${SLEEP_DROP_SUFFIX}`
        );
      }

      const at = damage === "stale" ? now + SLEEP_DROP_MAX_AGE_MS + 1 : now;
      const first = yield* readSleepDrops(config, new Set(), at);

      if (damage === "intact") {
        expect(first).toEqual([{ drop, id: drop.id }]);
        expect(yield* readSleepDrops(config, new Set([drop.id]), at)).toEqual(
          []
        );
      } else {
        expect(first.every((reading) => "refused" in reading)).toBe(true);
      }
    }).pipe(Effect.scoped, quiet, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 24 } }
);
