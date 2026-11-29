import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Schema, Struct } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { LaunchdAlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import { FleetDigest } from "../../../stacks/nest/digest-config.ts";
import { digest } from "../../../stacks/nest/digest.ts";
import { Digest } from "../../../stacks/nest/health.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";

const T0 = 1_800_000_000_000;

const target = "b".repeat(40);

const snapshot = {
  generatedAt: T0,
  hosts: [
    {
      heldReason: "smoke: import",
      host: "host-a",
      sha: "a".repeat(40),
      since: T0 - 7_200_000,
      status: "held",
      target,
    },
  ],
  target,
  version: 1,
};

it.effect.prop(
  "the clients line is one more digest reason and never changes digest status",
  [StageConfig, LaunchdAlarmSettings, Digest],
  ([base, alarm, health]) =>
    Effect.gen(function* clientsLine() {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const versions = `${directory}/client-versions.json`;

      yield* TestClock.setTime(T0);
      yield* fs.writeFileString(versions, JSON.stringify(snapshot));
      yield* fs.makeDirectory(`${directory}/quarantine`);
      yield* fs.writeFileString(`${directory}/receipts`, "");

      const run = Effect.fn("digestRun")(function* digestRun(
        name: string,
        clientVersions?: string
      ) {
        const state = `${directory}/${name}`;

        yield* fs.makeDirectory(state);

        const settings = {
          ...Struct.omit(alarm, ["clientVersions"]),
          sources: { doctor: false, quarantine: false, receipts: false },
        };

        yield* digest(
          {
            ...base,
            alarm:
              clientVersions === undefined
                ? settings
                : { ...settings, clientVersions },
            comms: {
              local: {
                quarantine: `${directory}/quarantine`,
                receipts: `${directory}/receipts`,
              },
            },
            runtime: { ...base.runtime, RAT_KING_STATE_DIR: state },
          },
          () => Effect.succeed(health)
        );

        const written = yield* fs.readFileString(`${state}/health.jsonl`);

        return yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(FleetDigest)
        )(written.trim());
      });

      const without = yield* run("without");
      const withClients = yield* run("with", versions);

      expect(withClients.status).toBe(without.status);
      expect(withClients.reasons).toEqual([
        ...without.reasons,
        "clients: T bbbbbbb; host-a held (smoke: import)",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);
