import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, ConfigProvider, Effect, Exit, Schema } from "effect";
import { expect } from "vitest";

import { configuration } from "../../../stacks/nest/config.ts";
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

      const error = yield* configure("15G").pipe(Effect.flip);

      expect(error._tag).toBe("FleetMemoryBudgetRefused");
      const exact = `${15_360 + extra}M`;
      expect((yield* configure(exact)).memoryMax).toBe(exact);
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "fleet celld starts reclaim 1G below its hard cap, for the 7G default and any inventory override, and refuses an override with no room",
  {
    gib: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 64, minimum: 2 }))
    ),
    half: Arbitrary.schema(Schema.Boolean),
    tight: Arbitrary.schema(Schema.Literals(["1G", "1024M", "512M"])),
  },
  ({ gib, half, tight }) =>
    Effect.gen(function* celldReclaim() {
      const configure = (host: typeof node & { celldMemoryMax?: string }) =>
        configuration(host).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                RAT_KING_SLICE_MEMORY_MAX: "100G",
                RAT_KING_STAGE: "fleet",
              })
            )
          )
        );

      const fallback = yield* configure(node);
      expect([fallback.nodeMemoryHigh, fallback.nodeMemoryMax]).toEqual([
        "6G",
        "7G",
      ]);
      expect(
        (yield* configure({ ...node, celldMemoryMax: "7G" })).nodeMemoryHigh
      ).toBe(fallback.nodeMemoryHigh);

      const cap = half ? `${gib}.5G` : `${gib}G`;
      const overridden = yield* configure({ ...node, celldMemoryMax: cap });
      expect(overridden.nodeMemoryMax).toBe(cap);
      expect(overridden.nodeMemoryHigh).toBe(
        half ? `${(gib - 1) * 1024 + 512}M` : `${gib - 1}G`
      );

      const refused = yield* configure({
        ...node,
        celldMemoryMax: tight,
      }).pipe(Effect.flip);

      expect(refused._tag).toBe("FleetMemoryBudgetRefused");
      expect(refused.message).toContain(`celldMemoryMax=${tight}`);
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "fleet refuses runtime/sidecar overrides, honours an explicit cap and projects its fixed mailbox host contract",
  {
    memory: Arbitrary.schema(Schema.Literals(["15G", "15360M", "15.5G"])),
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

      const permitted = mode === "faux" && !sidecar;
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
