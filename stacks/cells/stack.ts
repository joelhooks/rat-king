import {
  capacityCheckScript,
  capacityCheckTimer,
  capacityCheckUnit,
  chunkCheckScript,
  chunkCheckTimer,
  chunkCheckUnit,
} from "@rat-king/alchemy-nest";
import * as Output from "alchemy/Output";
import { Effect, Path } from "effect";

import { sidecarUnit } from "../../packages/alchemy-nest/src/agent-runtime-files.ts";
import { Celld } from "../../packages/alchemy-nest/src/celld.ts";
import type { Node } from "../../packages/alchemy-nest/src/inventory-schema.ts";
import { ObjectStore } from "../../packages/alchemy-nest/src/object-store.ts";
import { operatorBundle } from "../../packages/alchemy-nest/src/operator-build.ts";
import {
  RemoteFile,
  SystemdUnit,
} from "../../packages/alchemy-nest/src/providers.ts";
import type { CredentialNames } from "../../packages/alchemy-nest/src/store-credentials.ts";
import { backupTimer, backupUnit } from "../nest/backup-units.ts";
import { fleetCelldBinary } from "../nest/celld-build.ts";

export const cellsStage = "hosted-cells";

export const cellsStack = Effect.fn("Cells.stack")(function* cellsStack(input: {
  readonly host: Node;
  readonly credentials: CredentialNames;
  readonly backupRoot: string;
  readonly commit: string;
  readonly version: string;
  readonly celldBinary?: ReturnType<typeof fleetCelldBinary>;
  readonly sealedSidecar?: {
    readonly credentialId: string;
    readonly nodePath?: string;
    readonly revision: string;
  };
}) {
  const { host, credentials, commit, version } = input;
  const path = yield* Path.Path;

  const runner = yield* operatorBundle(
    yield* path.fromFileUrl(
      new URL("../nest/backup-runner.ts", import.meta.url)
    )
  );

  const storageWaitBundle = yield* operatorBundle(
    yield* path.fromFileUrl(new URL("../nest/restart-gate.ts", import.meta.url))
  );

  const slice = yield* ObjectStore.Slice({
    cpuQuota: "350%",
    home: host.home,
    memoryHigh: "4608M",
    memoryMax: "5G",
  });

  const bucket = yield* ObjectStore.Bucket("store", {
    credentials,
    host,
    memoryMax: "1536M",
    name: "hosted-cells",
    purgeOnDelete: false,
    slice: slice.sha256,
    volumeMax: 32,
  });

  const node = yield* Celld.Node("celld", {
    binary: input.celldBinary ?? fleetCelldBinary(host.home),
    bucket,
    host,
    memoryMax: "3G",
    purgeOnDelete: false,
    storageWaitBundle,
    tuning: { CELLD_LTX_LOCAL_L0_KEEP: "32" },
    workerIPv4: "127.0.0.1",
  });

  const backup = yield* RemoteFile("backup-runner", {
    content: runner,
    mode: 0o600,
    path: Output.interpolate`${bucket.bin}/mailbox-backup.mjs`,
  });

  const lock = yield* RemoteFile("backup-lock", {
    content: "",
    mode: 0o600,
    path: Output.interpolate`${bucket.configuration}/mailbox-backup.lock`,
  });

  const service = yield* SystemdUnit("backup-service", {
    ...backupUnit({
      backupRoot: input.backupRoot,
      commit,
      dataRoot: host.dataRoot,
      healthUrl: "http://127.0.0.1:18787/.well-known/celld/health",
      home: host.home,
      ready: commit,
      target: "cells",
      version,
    }),
    restartOn: [backup.sha256, node.unit.sha256, lock.sha256],
  });

  yield* SystemdUnit("backup-timer", {
    ...backupTimer(host.home, commit, {
      calendar: "*-*-* 12:00:00 UTC",
      persistent: false,
      target: "cells",
    }),
    restartOn: [service.sha256],
  });

  const chunkCheck = yield* RemoteFile("chunk-check", {
    content: chunkCheckScript(bucket.layout, "hosted-cells"),
    mode: 0o600,
    path: Output.interpolate`${bucket.bin}/chunk-check.py`,
  });

  const chunkCheckRun = yield* SystemdUnit(
    "chunk-check-service",
    Output.all(chunkCheck.path, chunkCheck.sha256, slice.sha256).pipe(
      Output.map(([script, ...ready]) =>
        chunkCheckUnit(host.home, script, ready, bucket.layout)
      )
    )
  );

  yield* SystemdUnit(
    "chunk-check-timer",
    chunkCheckRun.sha256.pipe(
      Output.map((sha256) =>
        chunkCheckTimer(host.home, [sha256], bucket.layout)
      )
    )
  );

  const capacityCheck = yield* RemoteFile("capacity-check", {
    content: capacityCheckScript(bucket.layout, "hosted-cells"),
    mode: 0o600,
    path: Output.interpolate`${bucket.bin}/capacity-check.py`,
  });

  const capacityCheckRun = yield* SystemdUnit(
    "capacity-check-service",
    Output.all(capacityCheck.path, capacityCheck.sha256, slice.sha256).pipe(
      Output.map(([script, ...ready]) =>
        capacityCheckUnit(host.home, script, ready, bucket.layout)
      )
    )
  );

  yield* SystemdUnit(
    "capacity-check-timer",
    capacityCheckRun.sha256.pipe(
      Output.map((sha256) =>
        capacityCheckTimer(host.home, [sha256], bucket.layout)
      )
    )
  );

  if (input.sealedSidecar !== undefined) {
    yield* SystemdUnit("claude-sidecar", {
      ...sidecarUnit(
        host.home,
        input.sealedSidecar.revision,
        input.sealedSidecar
      ),
      restartOn: [slice.sha256, input.sealedSidecar.revision],
    });
  }

  return node;
});
