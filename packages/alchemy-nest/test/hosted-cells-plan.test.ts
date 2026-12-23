import * as Test from "@alchemy.run/test/Vitest";
import { NodePath } from "@effect/platform-node";
import { Effect, Layer, Schema } from "effect";
import { expect } from "vitest";

import { cellsProviders } from "../../../stacks/cells/plan.ts";
import { cellsStack, cellsStage } from "../../../stacks/cells/stack.ts";
import { NodeSchema } from "../src/inventory-schema.ts";
import { checkedStack } from "./checked-stack.ts";

const { test } = Test.make({
  providers: cellsProviders.pipe(Layer.provide(NodePath.layer)),
  stage: cellsStage,
});

test.provider(
  "dedicated cells keep state and back up outside the guest snapshot window",
  (scratch) =>
    Effect.gen(function* cellsPlan() {
      const host = yield* Schema.decodeEffect(NodeSchema)({
        dataRoot: "/srv/example/desks",
        home: "/home/example",
        ssh: "example",
        tailnetIPv4: "203.0.113.10",
      });

      const plan = yield* checkedStack(scratch).plan(
        cellsStack({
          backupRoot: "/mnt/example/ml/example-cells",
          commit: "a".repeat(40),
          credentials: {
            accessKey: "example-access",
            secretKey: "example-secret",
          },
          host,
          sealedSidecar: {
            credentialId: "example-model",
            revision: "fixture-release",
          },
          version: "example",
        })
      );

      const resources = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
      )(JSON.stringify(plan.resources));

      expect(JSON.stringify(resources["celld/node"])).toContain(
        "127.0.0.1:18787"
      );
      expect(JSON.stringify(resources["backup-service"])).toContain(
        "/mnt/example/ml/example-cells"
      );
      const sidecar = JSON.stringify(resources["claude-sidecar"]);
      expect(sidecar).toContain(
        '["LoadCredentialEncrypted","example-model:/home/example/.config/rat-king/credentials/example-model.cred"]'
      );
      expect(sidecar).toContain("sidecar.mjs --sealed");
      expect(sidecar).toContain('["LimitCORE","0"]');
      expect(sidecar).not.toMatch(
        /EnvironmentFile|MODEL_GATEWAY_(?:CREDENTIAL|KEY_FILE)/u
      );
      const service = JSON.stringify(resources["backup-service"]);
      const timer = JSON.stringify(resources["backup-timer"]);
      expect(service).toContain("rat-king-cells-backup.service");
      expect(service).toContain("--cells");
      expect(timer).toContain("rat-king-cells-backup.timer");
      expect(timer).toContain('["Unit","rat-king-cells-backup.service"]');
      expect(JSON.stringify(resources["backup-timer"])).toContain(
        "12:00:00 UTC"
      );
      expect(JSON.stringify(resources["backup-timer"])).toContain(
        '["Persistent","false"]'
      );
      expect(JSON.stringify(resources)).not.toContain('"purgeOnDelete":true');
    }).pipe(Effect.provide(NodePath.layer))
);

test.provider(
  "dedicated cells make only celld wait for the store, and never let a broken wait stop celld",
  (scratch) =>
    Effect.gen(function* waitPlan() {
      const host = yield* Schema.decodeEffect(NodeSchema)({
        dataRoot: "/srv/example/desks",
        home: "/home/example",
        ssh: "example",
        tailnetIPv4: "203.0.113.10",
      });

      const plan = yield* checkedStack(scratch).plan(
        cellsStack({
          backupRoot: "/mnt/example/ml/example-cells",
          commit: "a".repeat(40),
          credentials: {
            accessKey: "example-access",
            secretKey: "example-secret",
          },
          host,
          version: "example",
        })
      );

      const resources = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
      )(JSON.stringify(plan.resources));

      const hooks = (id: string) =>
        [
          ...JSON.stringify(resources[id]).matchAll(
            /\["(?<hook>ExecStart(?:Pre|Post))","(?<command>(?:[^"\\]|\\.)*)"\]/gu
          ),
        ].map(({ groups }) => [groups?.hook, groups?.command]);

      expect(hooks("store/server")).toEqual([]);
      expect(hooks("celld/node")).toEqual([
        [
          "ExecStartPre",
          String.raw`-/usr/local/bin/node \"/home/example/.local/share/rat-king/bin/restart-gate.mjs\" 127.0.0.1 before-node`,
        ],
      ]);
      expect(JSON.stringify(resources["celld/storage-wait"])).toContain(
        "STORAGE_NOT_READY_STARTING_ANYWAY"
      );
    }).pipe(Effect.provide(NodePath.layer))
);
