import * as Test from "@alchemy.run/test/Vitest";
import { NodePath } from "@effect/platform-node";
import { offlineLayer } from "@rat-king/alchemy-nest/offline";
import { Effect, Layer, Result, Schema } from "effect";
import { expect } from "vitest";

import { celldMemoryLimits } from "../../../stacks/nest/config.ts";
import { fleetMemoryLimits } from "../../../stacks/nest/stop-memory.ts";
import { makeFakeShell } from "../src/fake-shell.ts";
import { Celld, ObjectStore } from "../src/index.ts";
import { NodeSchema } from "../src/inventory-schema.ts";
import type { Node } from "../src/inventory-schema.ts";
import { ReleaseSource } from "../src/release.ts";
import { renderUnit, UnitSchema } from "../src/systemd.ts";
import { assertDeclaredControlDropIns } from "../src/unit-control.ts";
import { checkedStack } from "./checked-stack.ts";

const host = {
  dataRoot: "/srv/example/mailbox",
  home: "/home/example",
  ssh: "example",
  tailnetIPv4: "203.0.113.10",
};

const plannedUnit = Schema.Struct({
  props: Schema.Struct({
    home: UnitSchema.fields.home,
    name: UnitSchema.fields.name,
    scope: UnitSchema.fields.scope,
    sections: UnitSchema.fields.sections,
  }),
});

const mailboxServices = (node: Node) =>
  Effect.gen(function* declareMailbox() {
    const slice = yield* ObjectStore.Slice(node.home, fleetMemoryLimits.slice);

    const bucket = yield* ObjectStore.Bucket("store", {
      host: node,
      legacyRandomCredentials: true,
      ...fleetMemoryLimits.seaweedfs,
      name: "example-cells",
      slice: slice.sha256,
      volumeMax: 2048,
    });

    return yield* Celld.Node("celld", {
      bucket,
      host: node,
      ...celldMemoryLimits(node),
    });
  });

const { test } = Test.make({
  providers: Layer.merge(ObjectStore.providers(), Celld.providers()).pipe(
    Layer.provide(offlineLayer),
    Layer.provide(NodePath.layer),
    Layer.provide(
      Layer.succeed(ReleaseSource, {
        get: () => Effect.die("Offline plan must not download"),
      })
    )
  ),
  stage: "celld-cgroup-plan-tests",
});

for (const privateView of [false, true]) {
  test.provider(
    privateView
      ? "opt-in inventory scopes the celld cgroup and its 5G limit with reclaim from 4G"
      : "default inventory renders the 18G fleet celld plan with reclaim from 16G",
    (scratch) =>
      Effect.gen(function* cgroupPlan() {
        const node = yield* Schema.decodeEffect(NodeSchema)(
          privateView
            ? { ...host, celldMemoryMax: "5G", privateCgroupView: true }
            : host
        );

        const plan = yield* checkedStack(scratch).plan(mailboxServices(node));

        const resources = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
        )(JSON.stringify(plan.resources));

        const declaration = yield* Schema.decodeUnknownEffect(plannedUnit)(
          resources["celld/node"]
        );

        const unit = renderUnit(declaration.props);

        expect(unit.includes("ProtectControlGroups=private\n")).toBe(
          privateView
        );
        expect(unit).toContain(
          `MemoryHigh=${privateView ? "4G" : "16G"}\nMemoryMax=${privateView ? "5G" : "18G"}\n`
        );
        expect(unit).toContain("Slice=rat-king.slice\n");
        expect(unit).not.toContain("PrivateUsers=");
        expect(unit).not.toContain("PrivateNetwork=");
        expect(unit).toMatchSnapshot();

        const fake = yield* makeFakeShell();
        const control = `/run/user/1000/systemd/user.control/${declaration.props.name}.d/50-MemoryHigh.conf`;

        const guarded = yield* assertDeclaredControlDropIns(
          {
            ...fake.shell,
            read: (path) =>
              Effect.succeed(
                path === control
                  ? new TextEncoder().encode("[Service]\nMemoryHigh=6G\n")
                  : undefined
              ),
          },
          declaration.props,
          [control]
        ).pipe(Effect.result);

        expect(Result.isFailure(guarded)).toBe(true);

        if (Result.isFailure(guarded)) {
          expect(guarded.failure.reason).toContain(
            `${control}' overrides declared MemoryHigh`
          );
        }
      })
  );
}
