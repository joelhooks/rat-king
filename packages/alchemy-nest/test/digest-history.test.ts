import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { LaunchdAlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import { digest } from "../../../stacks/nest/digest.ts";
import { Digest, DigestJson } from "../../../stacks/nest/health.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";

it.effect.prop(
  "digests that failed in between never make the next one forget the last readings",
  [
    StageConfig,
    LaunchdAlarmSettings,
    Digest,
    Digest,
    Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 0 })),
  ],
  ([base, alarm, older, newer, failures]) =>
    Effect.gen(function* remembered() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();

      yield* TestClock.setTime(1_800_000_000_000);

      const config = {
        ...base,
        alarm: { ...alarm, sources: { doctor: false, receipts: false } },
        runtime: { ...base.runtime, RAT_KING_STATE_DIR: state },
      };

      yield* digest(config, () => Effect.succeed(older));
      yield* digest(config, () => Effect.succeed(newer));

      yield* Effect.replicateEffect(
        digest(config, () =>
          Effect.fail(new FleetError({ reason: "example" }))
        ),
        failures,
        { discard: true }
      );

      const priors: (string | undefined)[] = [];

      yield* digest(config, (prior) =>
        Effect.sync(() => {
          priors.push(prior);

          return newer;
        })
      );

      expect(priors).toEqual([yield* Schema.encodeEffect(DigestJson)(newer)]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);
