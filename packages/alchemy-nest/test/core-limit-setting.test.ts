import * as Test from "@alchemy.run/test/Vitest";
import { NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { expect } from "vitest";

import { Celld, ObjectStore, renderUnits } from "../src/index.ts";
import { checkedStack } from "./checked-stack.ts";
import { Rendered, renderProviders } from "./instance-render.ts";

const host = {
  dataRoot: "/srv/example/mailbox",
  home: "/home/example",
  ssh: "example",
  tailnetIPv4: "203.0.113.10",
};

const LIMIT = "LimitCORE=1\n";

const on = (set: boolean) => (set ? { coreLimit: 1 as const } : {});

it.prop(
  "The core limit setting adds one line to the services it covers, and changes nothing where it is off",
  {
    instance: Schema.Literals(["rat-king", "mischief"]),
    node: Schema.Boolean,
    store: Schema.Boolean,
  },
  ({ instance, node, store }) => {
    const props =
      instance === "rat-king"
        ? {}
        : { dataRoot: "/srv/mischief", instance, portBase: 28_000 };

    const before = renderUnits(host, props);

    const after = renderUnits(host, props, {
      celld: on(node),
      seaweed: on(store),
    });

    expect(before.filter(({ text }) => text.includes("LimitCORE"))).toEqual([]);

    const covered = after
      .filter(({ text }) => text.includes(LIMIT))
      .map(({ path }) => path.split("/").at(-1));

    expect(covered).toEqual([
      ...(node ? [`${instance}-celld.service`] : []),
      ...(store
        ? [
            `${instance}-seaweedfs.service`,
            `${instance}-storage-retention.service`,
            `${instance}-storage-grow.service`,
          ]
        : []),
    ]);
    expect(
      after.map(({ path, text }) => ({ path, text: text.replace(LIMIT, "") }))
    ).toEqual(before);
  }
);

const { test: renderTest } = Test.make({
  providers: renderProviders.pipe(Layer.provide(NodePath.layer)),
  stage: "core-limit-setting-tests",
});

const deployed = (node: boolean, store: boolean) =>
  Effect.gen(function* deployedStack() {
    const dataRoot = "/srv/mischief";
    const instance = "mischief";
    const portBase = 28_000;
    const slice = yield* ObjectStore.Slice({ home: host.home, instance });

    const bucket = yield* ObjectStore.Bucket("store", {
      ...on(store),
      dataRoot,
      host,
      instance,
      legacyRandomCredentials: true,
      name: "mischief-cells",
      portBase,
      slice: slice.sha256,
    });

    return yield* Celld.Node("celld", {
      ...on(node),
      bucket,
      host,
      instance,
      portBase,
    });
  });

for (const [node, store] of [
  [true, false],
  [false, true],
] as const) {
  renderTest.provider(
    `a deploy limits exactly the services that ask for it: ${node ? "node" : "store"}`,
    (scratch) =>
      Effect.gen(function* limited() {
        yield* checkedStack(scratch).deploy(deployed(node, store));
        const { files } = yield* Rendered;

        const covered = [...files].flatMap(([path, text]) =>
          text.includes(LIMIT) ? [path.split("/").at(-1)] : []
        );

        expect(new Set(covered)).toEqual(
          new Set(
            node
              ? ["mischief-celld.service"]
              : [
                  "mischief-seaweedfs.service",
                  "mischief-storage-grow.service",
                  "mischief-storage-retention.service",
                ]
          )
        );
      })
  );
}
