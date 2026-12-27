import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Arbitrary,
  ConfigProvider,
  Duration,
  Effect,
  FileSystem,
  Logger,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  deployWindow,
  emptySources,
  observeAlarms,
} from "../../../stacks/nest/alarm-sources.ts";
import {
  backupStopBudgetMs,
  precopyBudget,
  snapshotBudget,
  snapshotLimit,
  stopRestartLimit,
} from "../../../stacks/nest/backup-limits.ts";
import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { phase } from "../../../stacks/nest/backup.ts";
import { configuration } from "../../../stacks/nest/config.ts";
import { sliceUnit } from "../src/service-units.ts";
import { renderUnit } from "../src/systemd.ts";
import { healthy } from "./maintenance-fixtures.ts";

const node = {
  dataRoot: "/srv/example",
  home: "/home/example",
  ssh: "example.invalid",
  tailnetIPv4: "203.0.113.10",
};

it.effect.prop(
  "the fleet cap renders 28G without changing proof, pilot or other instance defaults",
  { stage: Arbitrary.schema(Schema.Literals(["fleet", "pilot", "proof"])) },
  ({ stage }) =>
    Effect.gen(function* sliceContract() {
      const config = yield* configuration(node).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              RAT_KING_REMOTE_AGENT: "example",
              RAT_KING_REMOTE_DID: "did:web:example.invalid",
              RAT_KING_STAGE: stage,
            })
          )
        )
      );

      expect(config.nodeMemoryMax).toBe(stage === "fleet" ? "18G" : "8G");
      expect(config.storageCpuQuota).toBe(
        stage === "fleet" ? "300%" : undefined
      );
      expect(config.cpuQuota).toBe(
        { fleet: "500%", pilot: "150%", proof: "300%" }[stage]
      );
      expect(
        renderUnit(sliceUnit(node.home, config.memoryMax, config.cpuQuota))
      ).toContain(
        `MemoryMax=${{ fleet: "28G", pilot: "1536M", proof: "4G" }[stage]}\n`
      );
      expect(
        renderUnit(
          sliceUnit(node.home, undefined, undefined, { instance: "another" })
        )
      ).toContain("MemoryMax=4G\n");
    }).pipe(Effect.provide(NodeServices.layer))
);

const pythonSeconds = Number(
  /^SNAPSHOT_BUDGET = (?<seconds>\d+)$/mu.exec(backupScript)?.groups?.seconds
);

it.each([
  ["Python snapshot timeout (s)", 240, () => pythonSeconds],
  [
    "runner failure-reporting margin (s)",
    5,
    () => Duration.toSeconds(snapshotLimit) - pythonSeconds,
  ],
  [
    "stop/restart allowance (s)",
    750,
    () => Duration.toSeconds(stopRestartLimit),
  ],
  ["maximum maintenance cover (s)", 7350, () => backupStopBudgetMs / 1000],
] as const)("%s is %i", (_name, expected, actual) => {
  expect(actual()).toBe(expected);
});

it.effect(
  "a slow backup still has stop and restart alarm cover after the deploy window would have expired",
  () =>
    Effect.gen(function* backupAlarmCover() {
      const fs = yield* FileSystem.FileSystem;
      const alarms = yield* fs.readFileString("stacks/nest/alarm-sources.ts");

      const allowanceMs = Number(
        /now - deploy.started \* 1000 < (?<milliseconds>[\d_]+)/u
          .exec(alarms)
          ?.groups?.milliseconds?.replaceAll("_", "")
      );

      const start = 1_800_000_000_000;
      const roundedFleetStopAndStartSeconds = 70;

      const worstCaseMs =
        (roundedFleetStopAndStartSeconds + Duration.toSeconds(snapshotLimit)) *
        1000;

      const now = start + worstCaseMs;

      expect(worstCaseMs).toBeGreaterThan(allowanceMs);
      expect(worstCaseMs).toBeLessThan(Duration.toMillis(stopRestartLimit));

      const deploy = {
        ...healthy,
        deploy: {
          phase: "restarting" as const,
          sha: "example",
          started: start / 1000,
        },
      };

      expect(deployWindow(deploy, start)).toBe(true);
      expect(deployWindow(deploy, now)).toBe(false);

      const stopped = {
        ...healthy,
        backup: { end: null, start },
        entered: start - 1000,
        health: 503,
      };

      const first = observeAlarms(emptySources, stopped, now - 1000);
      const during = observeAlarms(first.sources, stopped, now);

      expect(during.readings["celld.down"].status).toBe("maintenance");
      expect(JSON.stringify(during.readings["celld.down"])).toContain(
        "maintenance by backup"
      );

      const recovered = observeAlarms(
        during.sources,
        {
          ...stopped,
          backup: { end: now + 1000, start },
          entered: now,
          health: 200,
        },
        now + 1000
      );

      expect(recovered.readings["celld.restarted"].status).toBe("ok");
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect.each([
  { budget: snapshotBudget, elapsedMs: 180_000, name: "snapshot", warns: "" },
  {
    budget: snapshotBudget,
    elapsedMs: 180_001,
    name: "snapshot",
    warns: "BACKUP_SNAPSHOT_CAPACITY",
  },
  {
    budget: precopyBudget(Duration.minutes(4)),
    elapsedMs: 180_000,
    name: "precopy",
    warns: "",
  },
  {
    budget: precopyBudget(Duration.minutes(4)),
    elapsedMs: 180_001,
    name: "precopy",
    warns: "BACKUP_PRECOPY_CAPACITY",
  },
  { budget: undefined, elapsedMs: 180_001, name: "stop-node", warns: "" },
])(
  "$name at $elapsedMs ms: capacity warning = $warns",
  ({ budget, elapsedMs, name, warns }) =>
    Effect.gen(function* phaseCapacity() {
      const warnings: unknown[] = [];
      const phases: unknown[] = [];

      const capture = Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            warnings.push(message);
          }

          if (logLevel === "Info") {
            phases.push(message);
          }
        }),
      ]);

      yield* phase(name, TestClock.adjust(elapsedMs), budget).pipe(
        Effect.provide(capture)
      );

      expect(phases).toEqual([["BACKUP_PHASE", name, elapsedMs]]);
      expect(warnings).toEqual(
        warns === "" ? [] : [[warns, "elapsedMs=180001", "budgetMs=240000"]]
      );
    })
);
