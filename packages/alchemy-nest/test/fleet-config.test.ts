import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, ConfigProvider, Effect, Exit, Layer, Schema } from "effect";
import { expect } from "vitest";

import {
  checkGuestCapacity,
  configuration,
  verifyFleetGuest,
} from "../../../stacks/nest/config.ts";
import { localExec } from "../src/local-exec.ts";
import { nodeUnit, sliceUnit, storeUnit } from "../src/service-units.ts";
import { renderUnit } from "../src/systemd.ts";

const node = {
  dataRoot: "/srv/example",
  home: "/home/example",
  ssh: "example.invalid",
  tailnetIPv4: "203.0.113.10",
};

const configureFleet = (celldMemoryMax?: string) =>
  configuration(
    celldMemoryMax === undefined ? node : { ...node, celldMemoryMax }
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            RAT_KING_SLICE_MEMORY_MAX: "28G",
            RAT_KING_STAGE: "fleet",
          })
        ),
        NodeServices.layer
      )
    )
  );

it.effect.prop(
  "fleet accepts only the declared inventory pair and exact lxcfs guest size",
  {
    delta: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 8192, minimum: 1 }))
    ),
  },
  ({ delta }) =>
    Effect.gen(function* guestBudget() {
      const guest = 32 * 1024 ** 3;

      yield* checkGuestCapacity("28G", `${guest}\n`);

      for (const reading of [
        String(guest - delta),
        String(guest + delta),
        "max",
        "",
      ]) {
        yield* checkGuestCapacity("28G", reading).pipe(Effect.flip);
      }

      yield* checkGuestCapacity(
        String(28 * 1024 ** 3 + delta),
        String(guest)
      ).pipe(Effect.flip);

      for (const cap of [undefined, "18G", "18432M"]) {
        const config = yield* configureFleet(cap);

        expect([config.nodeMemoryHigh, config.nodeMemoryMax]).toEqual([
          "16G",
          "18G",
        ]);
      }

      for (const cap of [
        "8G",
        `${18 * 1024 - delta}M`,
        `${18 * 1024 + delta}M`,
      ]) {
        const failure = yield* configureFleet(cap).pipe(Effect.flip);

        expect(failure._tag).toBe("FleetMemoryBudgetRefused");
      }
    })
);

it.effect("the target shell reads only the lxcfs MemTotal in bytes", () =>
  Effect.gen(function* guestShell() {
    const shell = yield* localExec;

    yield* verifyFleetGuest({
      exec: (argv) =>
        shell.exec([
          ...argv.slice(0, 2),
          `from unittest.mock import patch
def read(path):
    return {'/proc/meminfo':'MemTotal: 33554432 kB\\n'}[str(path)]
with patch('pathlib.Path.read_text',read):
    exec(${JSON.stringify(argv[2])})`,
        ]),
    }).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
    );
  }).pipe(Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "fleet refuses runtime/sidecar overrides, honours an explicit cap and projects its fixed mailbox host contract",
  {
    memory: Arbitrary.schema(
      Schema.Literals(["28G", "28672M", "27.99999999999999999G"])
    ),
    mode: Arbitrary.schema(Schema.Literals(["faux", "gateway"])),
    sidecar: Arbitrary.schema(Schema.Boolean),
  },
  ({ mode, sidecar, memory }) =>
    Effect.gen(function* fleetContract() {
      const result = yield* configuration(node).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              RAT_KING_AGENT_MODEL: mode,
              RAT_KING_CLAUDE_SIDECAR: String(sidecar),
              RAT_KING_SLICE_MEMORY_MAX: memory,
              RAT_KING_STAGE: "fleet",
            })
          )
        ),
        Effect.exit
      );

      const permitted =
        mode === "faux" && !sidecar && memory !== "27.99999999999999999G";

      expect(Exit.isSuccess(result)).toBe(permitted);

      if (!Exit.isSuccess(result)) {
        return;
      }

      const config = result.value;
      expect(config.mailboxOnly).toBe(true);
      expect(config.hostedDid).toBe("");
      expect(config.remoteAgent).toBe("");
      expect(config.secretName).toBe("");
      expect(config.workerUrl).toBe("http://203.0.113.10:18787");

      const slice = renderUnit(
        sliceUnit(node.home, config.memoryMax, config.cpuQuota)
      );

      expect(slice).toContain(`MemoryMax=${memory}`);

      const restartGate = {
        address: node.tailnetIPv4,
        path: "/opt/example/restart-gate.mjs",
      };

      const store = renderUnit(
        storeUnit({
          binary: "/opt/example/weed",
          config: "/opt/example/s3.json",
          data: "/srv/example/seaweedfs",
          home: node.home,
          restartGate,
          restartOn: [],
        })
      );

      const cells = renderUnit(
        nodeUnit({
          binary: "/opt/example/celld",
          data: "/srv/example/celld",
          environment: "/opt/example/celld.env",
          host: node,
          restartGate,
          restartOn: [],
        })
      );

      for (const unit of [store, cells]) {
        expect(unit).toContain("ExecStartPost=/usr/local/bin/node");
        expect(unit).toContain("Restart=on-failure");
        expect(unit).toContain("WantedBy=default.target");
      }
    }).pipe(Effect.provide(NodeServices.layer))
);
