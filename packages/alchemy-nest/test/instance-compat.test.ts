import { NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { textDigest } from "../src/files.ts";
import { operatorBundle } from "../src/operator-build.ts";
import { nodeUnit, storeUnit } from "../src/service-units.ts";
import { renderUnit } from "../src/systemd.ts";

it.live(
  "the import-safe mailbox restart gate pins Effect 4.1.4 bundle bytes",
  () =>
    Effect.gen(function* baseline() {
      const bundle = yield* operatorBundle(
        new URL("../../../stacks/nest/restart-gate.ts", import.meta.url)
          .pathname
      );

      expect(textDigest(bundle)).toBe(
        "638ae487917521a761bf6680701914aa3439498236368663d0cad84b061f1349"
      );
    }).pipe(Effect.provide(NodePath.layer))
);

it.live("restore changes leave the nightly mailbox runner byte-identical", () =>
  Effect.gen(function* nightlyRunner() {
    const bundle = yield* operatorBundle(
      new URL("../../../stacks/nest/backup-runner.ts", import.meta.url).pathname
    );

    expect(textDigest(bundle)).toBe(
      "0ef078e48213d1481c6411cb4fc7487d3ffd793a2531ccfc760a1af3858c4bd5"
    );
  }).pipe(Effect.provide(NodePath.layer))
);

it("gated mailbox units keep main 920884e bytes", () => {
  const host = {
    dataRoot: "/srv/example/mailbox",
    home: "/home/example",
    ssh: "example",
    tailnetIPv4: "203.0.113.10",
  };

  const restartGate = {
    address: host.tailnetIPv4,
    path: `${host.home}/.local/share/rat-king/bin/restart-gate.mjs`,
  };

  const node = nodeUnit({
    binary: `${host.home}/.local/share/rat-king/bin/celld`,
    data: `${host.dataRoot}/celld`,
    environment: `${host.home}/.config/rat-king/celld.env`,
    host,
    restartGate,
    restartOn: [],
    storageDiagnostic: `${host.home}/.local/share/rat-king/bin/storage-maintenance.py`,
  });

  const store = storeUnit({
    binary: `${host.home}/.local/share/rat-king/bin/weed`,
    config: `${host.home}/.config/rat-king/s3.json`,
    data: `${host.dataRoot}/seaweedfs`,
    home: host.home,
    restartGate,
    restartOn: [],
  });

  expect({
    node: textDigest(renderUnit(node)),
    store: textDigest(renderUnit(store)),
  }).toMatchSnapshot();
});
