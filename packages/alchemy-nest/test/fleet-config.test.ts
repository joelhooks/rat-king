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

it.effect.prop(
  "the fleet floor is the inventory celld cap plus the SeaweedFS high mark, including fractional GiB",
  {
    extra: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 2048, minimum: 1 }))
    ),
  },
  ({ extra }) =>
    Effect.gen(function* fleetFloor() {
      const host = { ...node, celldMemoryMax: `${7168 + extra}M` };

      const configure = (slice: string) =>
        configuration(host).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                RAT_KING_SLICE_MEMORY_MAX: slice,
                RAT_KING_STAGE: "fleet",
              })
            )
          )
        );

      const error = yield* configure("17G").pipe(Effect.flip);

      expect(error._tag).toBe("FleetMemoryBudgetRefused");
      const exact = `${17_408 + extra}M`;
      expect((yield* configure(exact)).memoryMax).toBe(exact);
    }).pipe(Effect.provide(NodeServices.layer))
);

const configureFleet = (celldMemoryMax?: string) =>
  configuration(
    celldMemoryMax === undefined ? node : { ...node, celldMemoryMax }
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            RAT_KING_SLICE_MEMORY_MAX: "100T",
            RAT_KING_STAGE: "fleet",
          })
        ),
        NodeServices.layer
      )
    )
  );

const gibBytes = 2 ** 30;

it.effect.prop(
  "the target needs a declared 32 GiB plus usable headroom; firmware can reduce MemTotal",
  {
    short: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 1024, minimum: 1 }))
    ),
  },
  ({ short }) =>
    Effect.gen(function* guestBudget() {
      const limit = 32 * gibBytes;
      const total = 31.5 * gibBytes;

      yield* checkGuestCapacity("28G", `${limit} ${total}\n`);

      for (const reading of [
        `${limit - short} ${total}`,
        `${limit} ${31 * gibBytes - short}`,
        `${16 * gibBytes} ${total}`,
        `max ${total}`,
        "",
      ]) {
        expect(
          (yield* checkGuestCapacity("28G", reading).pipe(Effect.flip))._tag
        ).toBe("FleetMemoryBudgetRefused");
      }

      yield* checkGuestCapacity(
        String(28 * gibBytes + short),
        `${limit} ${limit}`
      ).pipe(Effect.flip);
    })
);

it.effect("the target shell reads guest root limit and MemTotal in bytes", () =>
  Effect.gen(function* guestShell() {
    const shell = yield* localExec;

    yield* verifyFleetGuest({
      exec: (argv) =>
        shell.exec([
          ...argv.slice(0, 2),
          `from unittest.mock import patch
def read(path):
    return {'/sys/fs/cgroup/memory.max':'34359738368\\n','/proc/meminfo':'MemTotal: 33030144 kB\\n'}[str(path)]
with patch('pathlib.Path.read_text',read):
    exec(${JSON.stringify(argv[2])})`,
        ]),
    }).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
    );
  }).pipe(Effect.provide(NodeServices.layer))
);

const exactGib = (bytes: number) => {
  const digits = (BigInt(bytes) * 5n ** 30n).toString().padStart(31, "0");

  return `${digits.slice(0, -30)}.${digits.slice(-30)}G`;
};

const Count = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ maximum, minimum })));

it.effect(
  "fleet celld leaves 2G for bursts by default and honours smaller overrides",
  () =>
    Effect.gen(function* celldDefault() {
      const fallback = yield* configureFleet();

      expect([fallback.nodeMemoryHigh, fallback.nodeMemoryMax]).toEqual([
        "16G",
        "18G",
      ]);
      expect((yield* configureFleet("7G")).nodeMemoryHigh).toBe("6G");
    })
);

it.effect.prop(
  "inventory celld caps in K, M, G and T derive a high mark exactly 1 GiB lower",
  {
    gib: Count(2, 64),
    half: Arbitrary.schema(Schema.Literals(["0.5T", "0.25T"])),
    high: Count(0, 1023),
    rest: Count(1, 1023),
    tib: Count(1, 4),
  },
  ({ gib, half, high, rest, tib }) =>
    Effect.gen(function* celldOverrides() {
      const cases = [
        [`${1_048_576 + 1024 * high + rest}K`, `${1024 * high + rest}K`],
        [`${1024 + 1024 * high + rest}M`, `${1024 * high + rest}M`],
        [`${gib}G`, `${gib - 1}G`],
        [`${gib}.5G`, `${(gib - 1) * 1024 + 512}M`],
        [`${tib}T`, `${tib * 1024 - 1}G`],
        [half, half === "0.5T" ? "511G" : "255G"],
      ] as const;

      for (const [cap, expected] of cases) {
        const limits = yield* configureFleet(cap);

        expect([limits.nodeMemoryHigh, limits.nodeMemoryMax]).toEqual([
          expected,
          cap,
        ]);
      }
    })
);

it.effect.prop(
  "fractional celld caps are read as exact bytes, so a high mark off a KiB boundary renders as bare bytes",
  { kib: Count(0, 63 * 1_048_576), rest: Count(1, 1023) },
  ({ kib, rest }) =>
    Effect.gen(function* celldExact() {
      const max = gibBytes + 1024 * kib + rest;

      expect((yield* configureFleet(exactGib(max))).nodeMemoryHigh).toBe(
        `${max - gibBytes}`
      );
      expect(
        (yield* configureFleet("7.9999999999999998G")).nodeMemoryHigh
      ).toBe(`${7 * gibBytes - 1}`);
    })
);

it.effect.prop(
  "celld caps at or below 1 GiB refuse, and the first bytes above it derive a high mark of those bytes",
  {
    above: Count(1, 1023),
    tight: Arbitrary.schema(
      Schema.Literals([
        "0",
        "0.0G",
        "512M",
        "0.5G",
        "1G",
        "1024M",
        "1048576K",
        "1073741824",
        "1.0000000001G",
      ])
    ),
  },
  ({ above, tight }) =>
    Effect.gen(function* celldCutoff() {
      const refused = yield* configureFleet(tight).pipe(Effect.flip);

      expect(refused._tag).toBe("FleetMemoryBudgetRefused");
      expect(refused.message).toContain(`celldMemoryMax=${tight}`);
      expect(
        (yield* configureFleet(`${gibBytes + above}`)).nodeMemoryHigh
      ).toBe(`${above}`);
    })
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
