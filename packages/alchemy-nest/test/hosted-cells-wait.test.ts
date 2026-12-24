import * as Test from "@alchemy.run/test/Vitest";
import { NodePath } from "@effect/platform-node";
import * as Output from "alchemy/Output";
import { Effect, Layer } from "effect";
import { expect } from "vitest";

import { cellsStack, cellsStage } from "../../../stacks/cells/stack.ts";
import { fleetCelldBinary } from "../../../stacks/nest/celld-build.ts";
import { Celld } from "../src/celld.ts";
import { instanceDeleteCustody } from "../src/delete-custody.ts";
import { renderUnits } from "../src/instance-units.ts";
import { instanceLayout } from "../src/instance.ts";
import { ObjectStore } from "../src/object-store.ts";
import { operatorBundle } from "../src/operator-build.ts";
import { SecretSource } from "../src/secret-source.ts";
import { checkedStack } from "./checked-stack.ts";
import { Rendered, renderProviders } from "./instance-render.ts";

const host = {
  dataRoot: "/srv/example/desks",
  home: "/home/example",
  ssh: "example",
  tailnetIPv4: "203.0.113.10",
};

const input = {
  backupRoot: "/mnt/example/ml/example-cells",
  commit: "a".repeat(40),
  credentials: { accessKey: "example-access", secretKey: "example-secret" },
  host,
  version: "example",
};

const { test } = Test.make({
  providers: Layer.merge(
    renderProviders,
    SecretSource.fromRecord({
      "example-access": "invented-access",
      "example-secret": "invented-secret",
    })
  ),
  stage: cellsStage,
});

test.provider(
  "dedicated cells give only celld a start step, and it runs the default instance's gate program from the file the stack writes first",
  (scratch) =>
    Effect.gen(function* wiring() {
      const plan = yield* checkedStack(scratch).plan(cellsStack(input));

      const node = plan.resources["celld/node"];

      const upstream: unknown =
        node?.action === "create"
          ? Output.resolveUpstream(node.props)
          : undefined;

      expect(upstream).toHaveProperty(["celld/storage-wait"]);
      expect(plan.resources["celld/storage-wait"]).toMatchObject({
        props: { mode: 0o600 },
      });

      yield* checkedStack(scratch).deploy(cellsStack(input));

      const { files } = yield* Rendered;

      const steps = [...files].flatMap(([path, text]) =>
        path.endsWith(".service")
          ? [...text.matchAll(/^ExecStart(?:Pre|Post)=(?<command>.+)$/gmu)].map(
              ({ groups }) => ({ command: groups?.command ?? "", path })
            )
          : []
      );

      expect(steps).toHaveLength(1);
      expect(steps[0]?.path).toMatch(/\/rat-king-celld\.service$/u);

      const program = /"(?<path>[^"]+)" 127\.0\.0\.1 before-node$/u.exec(
        steps[0]?.command ?? ""
      )?.groups?.path;

      expect(files.get(program ?? "")).toBe(
        yield* operatorBundle(
          new URL("../../../stacks/nest/restart-gate.ts", import.meta.url)
            .pathname
        )
      );
    }).pipe(Effect.provide(NodePath.layer))
);

test.provider(
  "dedicated cells write the stored-file check and the capacity-file check their units run, for their own bucket, and a mail store gets no part of either",
  (scratch) =>
    Effect.gen(function* storeChecks() {
      yield* checkedStack(scratch).deploy(cellsStack(input));

      const { files } = yield* Rendered;
      const units = `${host.home}/.config/systemd/user`;

      for (const [check, target] of [
        ["chunk-check", 'ROOT = "/buckets/hosted-cells"'],
        [
          "capacity-check",
          'FILE = "/buckets/hosted-cells/fleet/capacity-v1.json"',
        ],
      ] as const) {
        const service = files.get(`${units}/rat-king-${check}.service`);

        const script =
          /^ExecStart=\/usr\/bin\/python3 "(?<path>[^"]+)"$/mu.exec(
            service ?? ""
          )?.groups?.path;

        expect(files.get(script ?? "")).toContain(target);
        expect(files.get(`${units}/rat-king-${check}.timer`)).toContain(
          `Unit=rat-king-${check}.service`
        );
        expect(
          renderUnits(host).filter(({ path, text }) =>
            `${path}${text}`.includes(check)
          )
        ).toEqual([]);
      }
    }).pipe(Effect.provide(NodePath.layer))
);

test.provider(
  "dedicated cells install the celld build they are given, and the shared fleet build otherwise",
  (scratch) =>
    Effect.gen(function* build() {
      const shared = fleetCelldBinary(host.home);
      const held = { ...shared, sha256: "b".repeat(64) };
      const installed = `${host.home}/.local/share/rat-king/bin/celld`;

      for (const [given, expected] of [
        [{ ...input, celldBinary: held }, held.sha256],
        [input, shared.sha256],
      ] as const) {
        yield* checkedStack(scratch).deploy(cellsStack(given));
        expect((yield* Rendered).files.get(installed)).toBe(
          `pinned binary ${expected}`
        );
      }
    }).pipe(Effect.provide(NodePath.layer))
);

test.provider(
  "a named instance with the store wait may delete every file it writes",
  (scratch) =>
    Effect.gen(function* custody() {
      const props = {
        dataRoot: "/srv/example/one",
        instance: "one",
        portBase: 31_440,
      };

      yield* checkedStack(scratch).deploy(
        Effect.gen(function* named() {
          const slice = yield* ObjectStore.Slice({
            home: host.home,
            instance: props.instance,
          });

          const bucket = yield* ObjectStore.Bucket("store", {
            ...props,
            credentials: input.credentials,
            host,
            name: "one-cells",
            restartGate: false,
            slice: slice.sha256,
          });

          return yield* Celld.Node("celld", {
            bucket,
            host,
            storageWaitBundle: "invented",
          });
        })
      );

      const written = [...(yield* Rendered).files.keys()].filter((path) =>
        path.includes("/one")
      );

      expect(written).toContain(
        `${host.home}/.local/share/one/bin/storage-wait.mjs`
      );
      expect(
        instanceDeleteCustody(host.home, instanceLayout(host, props)).files
      ).toEqual(expect.arrayContaining(written));
    }).pipe(Effect.provide(NodePath.layer))
);
