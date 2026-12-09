import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Arbitrary,
  ConfigProvider,
  Duration,
  Effect,
  Logger,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  backupStopBudgetMs,
  snapshotLimit,
  stopRestartLimit,
} from "../../../stacks/nest/backup-limits.ts";
import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { phase } from "../../../stacks/nest/backup.ts";
import { configuration } from "../../../stacks/nest/config.ts";
import { sliceUnit } from "../src/service-units.ts";
import { renderUnit } from "../src/systemd.ts";

const node = {
  dataRoot: "/srv/example",
  home: "/home/example",
  ssh: "example.invalid",
  tailnetIPv4: "203.0.113.10",
};

it.effect.prop(
  "the fleet cap renders 14G without changing proof, pilot or other instance defaults",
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

      expect(
        renderUnit(sliceUnit(node.home, config.memoryMax, config.cpuQuota))
      ).toContain(
        `MemoryMax=${{ fleet: "14G", pilot: "1536M", proof: "4G" }[stage]}\n`
      );
      expect(
        renderUnit(
          sliceUnit(node.home, undefined, undefined, { instance: "another" })
        )
      ).toContain("MemoryMax=4G\n");
    }).pipe(Effect.provide(NodeServices.layer))
);

it.each([
  [
    "Python snapshot timeout (s)",
    150,
    () =>
      Number(
        /^SNAPSHOT_BUDGET = (?<seconds>\d+)$/mu.exec(backupScript)?.groups
          ?.seconds
      ),
  ],
  ["runner timeout (s)", 155, () => Duration.toSeconds(snapshotLimit)],
  [
    "stop/restart allowance (s)",
    660,
    () => Duration.toSeconds(stopRestartLimit),
  ],
  ["maximum maintenance cover (s)", 7260, () => backupStopBudgetMs / 1000],
] as const)("%s is %i", (_name, expected, actual) => {
  expect(actual()).toBe(expected);
});

it.effect.each([
  { elapsedMs: 112_499, name: "snapshot", warns: false },
  { elapsedMs: 112_500, name: "snapshot", warns: false },
  { elapsedMs: 112_501, name: "snapshot", warns: true },
  { elapsedMs: 112_501, name: "precopy", warns: false },
])(
  "$name at $elapsedMs ms: capacity warning = $warns",
  ({ elapsedMs, name, warns }) =>
    Effect.gen(function* snapshotCapacity() {
      const warnings: unknown[] = [];

      const capture = Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            warnings.push(message);
          }
        }),
      ]);

      yield* phase(name, TestClock.adjust(elapsedMs)).pipe(
        Effect.provide(capture)
      );

      expect(warnings).toEqual(
        warns
          ? [
              [
                "BACKUP_SNAPSHOT_CAPACITY",
                "elapsedMs=112501",
                "budgetMs=150000",
              ],
            ]
          : []
      );
    })
);
