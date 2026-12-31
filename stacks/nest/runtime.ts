import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { adopt } from "alchemy/AdoptPolicy";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { AuthProvidersLive } from "alchemy/Auth/Registry";
import { deploy } from "alchemy/Deploy";
import { destroy } from "alchemy/Destroy";
import { evalStack } from "alchemy/EvalStack";
import { layerNonInteractive } from "alchemy/Interaction";
import * as Plan from "alchemy/Plan";
import { localState } from "alchemy/State/LocalState";
import {
  Clock,
  Config,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import { provision } from "../../apps/mailbox/cli/provision.ts";
import { secretStoreLayer } from "../../apps/mailbox/cli/secrets.ts";
import { Documents } from "../../apps/mailbox/src/auth.ts";
import { sidecarUnit } from "../../packages/alchemy-nest/src/agent-runtime-files.ts";
import {
  deleteDirectory,
  reconcileDirectory,
  refuse,
} from "../../packages/alchemy-nest/src/files.ts";
import { HostShell, must } from "../../packages/alchemy-nest/src/host-shell.ts";
import {
  Host,
  layer as inventoryLayer,
} from "../../packages/alchemy-nest/src/host.ts";
import { stopUnlessServing } from "../../packages/alchemy-nest/src/listener-cleanup.ts";
import { listenerProbe } from "../../packages/alchemy-nest/src/listener-probe.ts";
import { deleteDeclaredUnit } from "../../packages/alchemy-nest/src/systemd.ts";
import { removeStoreSockets } from "../../packages/alchemy-nest/src/unit-cleanup.ts";
import { withAlarmHeartbeat } from "./alarm-heartbeat.ts";
import { DeployMarker } from "./alarm-sources.ts";
import type { WindowReceipt } from "./alarm-sources.ts";
import { readWindowReceipts } from "./alarm-windows.ts";
import {
  configuration,
  verifyFleetGuest,
  stageName,
  workerIPv4,
  workerUrl,
} from "./config.ts";
import type { guestCapacity } from "./config.ts";
import {
  collectHealth,
  defaultGrowthLimits,
  digestFrom,
  DigestJson,
} from "./health.ts";
import { askRunning, checkLoginOrder, publishInOrder } from "./login-order.ts";
import { recordMemory, transitionMemory } from "./memory-transition.ts";
import { nestProviders } from "./nest-providers.ts";
import { qualifyPlanActions } from "./plan-guard.ts";
import { mailboxManifest } from "./prepared-manifest.ts";
import type { PreparedFleetPayload } from "./prepared-payload.ts";
import { isDeferredAdoption, qualifyRecoveryPlan } from "./recovery-plan.ts";
import { restoreJob } from "./restore-job.ts";
import { probeRestoreReader } from "./restore-transfer.ts";
import { preflightRestore } from "./restore.ts";
import { announceRestart } from "./ship-notice.ts";
import { sendShipNotification } from "./ship-notify.ts";
import { recoverStorageUnits } from "./ship-recover.ts";
import {
  appendRestartEvent,
  guardRestartPlan,
  observeShipDeploy,
} from "./ship-restart.ts";
import { expectedRestarts, stageShipUnits } from "./ship-unit-stage.ts";
import { connection, nestStack, nest } from "./stack.ts";
import { StageConfig, FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";

export const claudeMtimeScript = String.raw`
import glob, json, os, sys
home = sys.argv[1]
paths = sorted(set(glob.glob(home + "/.claude*") + [home + "/.local/bin/claude"]))
print(json.dumps({path: os.lstat(path).st_mtime_ns if os.path.lexists(path) else None for path in paths}))
`;

export type Action =
  | "stop"
  | "prepare"
  | "plan"
  | "deploy"
  | "backup"
  | "restore"
  | "restore-reconcile"
  | "restore-close"
  | "restore-snapshot"
  | "restore-status"
  | "restore-reader-probe"
  | "listeners"
  | "destroy-plan"
  | "destroy"
  | "teardown-probe"
  | "recover-delete";

const mailboxUnits = [
  "rat-king-celld.service",
  "rat-king-seaweedfs.service",
  "rat-king-claude-sidecar.service",
];

const celldServing = (
  stage: Parameters<typeof workerUrl>[0],
  node: Parameters<typeof workerUrl>[1]
) =>
  Effect.gen(function* probeVersion() {
    const client = yield* HttpClient.HttpClient;

    const response = yield* client.get(
      `${workerUrl(stage, node)}/.well-known/rat-king/version`
    );

    return response.status === 200;
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.provide(FetchHttpClient.layer),
    Effect.orElseSucceed(() => false)
  );

const requireFleet = (stage: string) =>
  stage === "fleet"
    ? Effect.void
    : refuse("Backup and restore require fleet stage");

const prepareFleetMemory = Effect.fn("Ship.prepareFleetMemory")(
  function* prepareFleetMemory(events: string) {
    const target = yield* (yield* Host).node(
      yield* Config.String("RAT_KING_LIVE_NODE")
    );

    yield* configuration(target);

    return yield* transitionMemory(yield* HostShell, target.home, events);
  }
);

const beforeShipDeploy = Effect.fn("Ship.beforeDeploy")(
  function* beforeShipDeploy(
    action: Action,
    stack: typeof nest,
    stage: "proof" | "pilot" | "fleet"
  ) {
    if (
      action !== "deploy" ||
      !(yield* Config.Boolean("RAT_KING_SHIP_MODE").pipe(
        Config.withDefault(false)
      ))
    ) {
      return yield* Effect.void;
    }

    const config = yield* Config.schema(
      Schema.fromJsonString(StageConfig),
      "RAT_KING_SHIP_CONFIG"
    );

    const attempt = config.shipAttempt;

    if (attempt === undefined) {
      return yield* refuse("Restart plan has no ship attempt");
    }

    const memory =
      stage === "fleet" ? yield* prepareFleetMemory(attempt.events) : undefined;

    const planned = yield* evalStack(stack, (spec) => Plan.make(spec), {
      stage,
    }).pipe(adopt(true));

    const restarts = expectedRestarts(Plan.describePlan(planned).resources);

    if (memory !== undefined) {
      yield* recordMemory(attempt.events, {
        ...memory,
        expectedRestarts: restarts,
      });
    }

    yield* Effect.log("FLEET_RELEASE_PLAN", {
      expectedRestarts: restarts,
      memory,
    });

    if (!restarts.celld) {
      return yield* Effect.void;
    }

    const shell = yield* HostShell;
    yield* guardRestartPlan(shell, true);

    yield* announceRestart(attempt, (text) =>
      sendShipNotification(config, text, false).pipe(
        Effect.provide(secretStoreLayer({}))
      )
    ).pipe(
      Effect.catch((error) =>
        Effect.gen(function* noticeRefused() {
          yield* Effect.logError("SHIP_PRENOTICE_FAILED", error.reason);
          yield* appendRestartEvent(attempt, {
            durationSeconds: 0,
            phase: "deferred",
            restarted: false,
            retryAt: (yield* Clock.currentTimeMillis) / 1000 + 60,
          });

          return yield* refuse("Restart deferred because pre-notice failed");
        })
      )
    );

    yield* guardRestartPlan(shell, true);

    return yield* stageShipUnits(planned, shell);
  }
);

export interface PreparedRuntimePorts {
  readonly beforeDeploy?: typeof beforeShipDeploy;
  readonly guestCapacity?: typeof guestCapacity;
  readonly running?: ReturnType<typeof askRunning>;
  readonly providers?: (
    trusted: ReturnType<typeof nestProviders>
  ) => ReturnType<typeof nestProviders>;
  readonly listener?: typeof listenerProbe;
}

const deploymentStack = Effect.fn("Nest.deploymentStack")(
  function* deploymentStack(
    action: Action,
    stage: "proof" | "pilot" | "fleet",
    payload: PreparedFleetPayload | undefined,
    ports: PreparedRuntimePorts
  ) {
    if (payload !== undefined) {
      yield* requireFleet(stage);

      const trusted = nestProviders(undefined, payload);

      return nestStack(
        undefined,
        payload,
        ports.providers?.(trusted) ?? trusted
      );
    }

    if (action !== "restore") {
      return nest;
    }

    yield* requireFleet(stage);

    const target = yield* (yield* Host).node(
      yield* Config.String("RAT_KING_LIVE_NODE")
    );

    const request = yield* preflightRestore(
      yield* HostShell,
      target.dataRoot,
      yield* Config.String("RAT_KING_BACKUP_ROOT"),
      target.home
    );

    return nestStack(request);
  }
);

const deployNest = Effect.fn("Nest.deploy")(function* deployNest(
  action: Action,
  stage: "proof" | "pilot" | "fleet",
  payload: PreparedFleetPayload | undefined,
  ports: PreparedRuntimePorts
) {
  if (!(yield* Config.Boolean("RAT_KING_START_APPROVED"))) {
    return yield* refuse("Host listener approval required");
  }

  const fs = yield* FileSystem.FileSystem;
  const directory = yield* Config.String("RAT_KING_STATE_DIR");

  if (!(yield* fs.exists(`${directory}/claude-mtimes.json`))) {
    return yield* refuse("Prepare must record Claude mtimes before deploy");
  }

  if (stage === "fleet") {
    yield* verifyFleetGuest(yield* HostShell, ports.guestCapacity);
  }

  const host = yield* (yield* Host).node(
    yield* Config.String("RAT_KING_LIVE_NODE")
  );

  const checked = yield* checkLoginOrder(
    directory,
    ports.running ?? askRunning(workerUrl(stage, host)),
    {
      commit: payload?.commit ?? (yield* Config.String("RAT_KING_COMMIT")),
      tables: mailboxManifest.loginTables,
    }
  );

  const stack = yield* deploymentStack(action, stage, payload, ports);

  yield* (ports.beforeDeploy ?? beforeShipDeploy)(action, stack, stage);

  yield* publishInOrder(checked, deploy({ stack, stage }).pipe(adopt(true)));
  const shell = yield* HostShell;

  const sidecar = yield* Config.Boolean("RAT_KING_CLAUDE_SIDECAR").pipe(
    Config.withDefault(false)
  );

  yield* (ports.listener ?? listenerProbe)(
    shell,
    workerIPv4(stage, host),
    true,
    sidecar
  ).pipe(
    Effect.onError(() =>
      stopUnlessServing(shell, celldServing(stage, host), mailboxUnits)
    )
  );
  yield* Effect.log("MAILBOX_DEPLOYED");

  return yield* Effect.void;
});

const runListenerAction = Effect.fn("Nest.listenerAction")(
  function* runListenerAction(
    action: Action,
    stage: Parameters<typeof workerUrl>[0],
    flags: readonly string[]
  ) {
    const shell = yield* HostShell;
    const hosts = yield* Host;

    const host = yield* hosts.node(yield* Config.String("RAT_KING_LIVE_NODE"));

    if (action !== "listeners") {
      yield* requireFleet(stage);

      if (action === "restore-status") {
        return yield* restoreJob(shell, host.home, flags);
      }

      if (action === "restore-reader-probe") {
        yield* probeRestoreReader(shell, host.home);

        return yield* Effect.void;
      }

      if (!(yield* Config.Boolean("RAT_KING_START_APPROVED"))) {
        return yield* refuse("Host listener approval required");
      }

      return yield* restoreJob(shell, host.home, flags, {
        backupRoot: yield* Config.String("RAT_KING_BACKUP_ROOT"),
        close: action === "restore-close",
        dataRoot: host.dataRoot,
        ipv4: workerIPv4(stage, host),
        reconcile: action === "restore-reconcile",
        sidecar: yield* Config.Boolean("RAT_KING_CLAUDE_SIDECAR").pipe(
          Config.withDefault(false)
        ),
      });
    }

    const sidecar = yield* Config.Boolean("RAT_KING_CLAUDE_SIDECAR").pipe(
      Config.withDefault(false)
    );

    yield* Effect.log(
      yield* listenerProbe(shell, workerIPv4(stage, host), true, sidecar).pipe(
        Effect.onError(() =>
          stopUnlessServing(shell, celldServing(stage, host), mailboxUnits)
        )
      )
    );

    return yield* Effect.void;
  }
);

export const run = (
  action: Action,
  payload?: PreparedFleetPayload,
  ports: PreparedRuntimePorts = {},
  flags: readonly string[] = []
) =>
  Effect.gen(function* runNestAction() {
    const stage = yield* stageName;

    if (payload !== undefined && action !== "deploy") {
      return yield* refuse(
        "A prepared payload may only enter fleet deployment"
      );
    }

    if (action === "backup") {
      yield* requireFleet(stage);

      yield* must(yield* HostShell, [
        "systemctl",
        "--user",
        "start",
        "rat-king-mailbox-backup.service",
      ]);
      yield* Effect.log("MAILBOX_BACKUP_FINISHED");

      return yield* Effect.void;
    }

    if (action === "stop") {
      yield* must(yield* HostShell, [
        "systemctl",
        "--user",
        "stop",
        "rat-king-celld.service",
        "rat-king-seaweedfs.service",
      ]);
      yield* Effect.log("MAILBOX_STOPPED");

      return yield* Effect.void;
    }

    if (action === "recover-delete") {
      const shell = yield* HostShell;
      const hosts = yield* Host;

      const host = yield* hosts.node(
        yield* Config.String("RAT_KING_LIVE_NODE")
      );

      yield* deleteDeclaredUnit(shell, sidecarUnit(host.home, ""));
      yield* removeStoreSockets(shell);
      yield* Effect.log("OWNED_RECOVERY_DELETE_PASSED");

      return yield* Effect.void;
    }

    if (action === "prepare") {
      const fs = yield* FileSystem.FileSystem;
      const shell = yield* HostShell;
      const hosts = yield* Host;

      const host = yield* hosts.node(
        yield* Config.String("RAT_KING_LIVE_NODE")
      );

      if ((yield* must(shell, ["uname", "-m"])).trim() !== "x86_64") {
        return yield* refuse("Wrong deployment architecture");
      }

      const snapshotPath = `${yield* Config.String("RAT_KING_STATE_DIR")}/claude-mtimes.json`;

      if (yield* fs.exists(snapshotPath)) {
        return yield* refuse(
          "Claude mtime snapshot already exists; preserve it and use a fresh state directory"
        );
      }

      const snapshot = yield* must(shell, [
        "python3",
        "-c",
        claudeMtimeScript,
        host.home,
      ]);

      yield* fs.writeFileString(snapshotPath, snapshot, { mode: 0o600 });

      for (const directory of [
        `${host.home}/.local/share/rat-king`,
        `${host.home}/.local/share/rat-king/bin`,
      ]) {
        yield* reconcileDirectory(
          shell,
          { mode: 0o700, path: directory },
          undefined,
          true
        );
      }

      const cliPath = `${host.home}/.local/share/rat-king/bin/mailbox.mjs`;
      yield* shell.write({
        bytes: yield* fs.readFile(yield* Config.String("RAT_KING_CLI_OUTPUT")),
        mode: 0o600,
        path: cliPath,
      });

      if (stage !== "proof") {
        if (!(yield* fs.exists(yield* Config.String("RAT_KING_DOCUMENTS")))) {
          return yield* refuse(
            "Mailbox-only public operator documents must exist before prepare"
          );
        }

        yield* Effect.log("MAILBOX_ONLY_PREPARED");

        return yield* Effect.void;
      }

      const remote = yield* must(shell, [
        "node",
        cliPath,
        "identity",
        "--as",
        yield* Config.String("RAT_KING_REMOTE_AGENT"),
        "--did",
        yield* Config.String("RAT_KING_REMOTE_DID"),
      ]);

      const local = yield* provision(
        yield* Config.String("HOME"),
        yield* Config.String("RAT_KING_LOCAL_AGENT"),
        yield* Config.String("RAT_KING_LOCAL_DID")
      );

      const remoteDocuments = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Documents)
      )(`[${remote}]`);

      const documents = yield* Schema.decodeUnknownEffect(Documents)([
        local,
        ...remoteDocuments,
      ]);

      yield* fs.writeFileString(
        yield* Config.String("RAT_KING_DOCUMENTS"),
        JSON.stringify(documents),
        { mode: 0o600 }
      );
      yield* Effect.log("PROOF_IDENTITIES_READY");

      return yield* Effect.void;
    }

    if (
      [
        "listeners",
        "restore-reconcile",
        "restore-close",
        "restore-snapshot",
        "restore-status",
        "restore-reader-probe",
      ].includes(action)
    ) {
      return yield* runListenerAction(action, stage, flags);
    }

    if (action === "teardown-probe") {
      const fs = yield* FileSystem.FileSystem;
      const shell = yield* HostShell;
      const hosts = yield* Host;

      const host = yield* hosts.node(
        yield* Config.String("RAT_KING_LIVE_NODE")
      );

      const script = yield* fs.readFileString(
        new URL("teardown-probe.py", import.meta.url).pathname
      );

      const result = yield* shell.exec([
        "python3",
        "-c",
        script,
        host.home,
        host.dataRoot,
        yield* fs.readFileString(
          `${yield* Config.String("RAT_KING_STATE_DIR")}/claude-mtimes.json`
        ),
      ]);

      yield* Effect.log(result.stdout);

      if (result.code !== 0) {
        return yield* refuse(
          "Teardown probe failed; retain state and report leftovers"
        );
      }

      return yield* Effect.void;
    }

    if (action === "destroy-plan") {
      const plan = yield* evalStack(nest, (stack) => Plan.destroy(stack), {
        stage,
      });

      yield* Effect.log(JSON.stringify(Plan.describePlan(plan)));
      yield* Effect.log(
        "EXPLICIT_OWNED_DELETE: configuration/agents (provisioned proof keys)"
      );

      return yield* Effect.void;
    }

    if (action === "destroy") {
      const shell = yield* HostShell;
      const hosts = yield* Host;

      const host = yield* hosts.node(
        yield* Config.String("RAT_KING_LIVE_NODE")
      );

      yield* deleteDirectory(shell, {
        mode: 0o700,
        path: `${host.home}/.config/rat-king/agents`,
        purgeRoot: `${host.home}/.config/rat-king`,
      });
      yield* destroy({ stack: nest, stage });
      yield* Effect.log("MAILBOX_DESTROYED");

      return yield* Effect.void;
    }

    if (action === "plan") {
      if (
        stage === "fleet" &&
        !(yield* Config.Boolean("RAT_KING_OFFLINE_PLAN").pipe(
          Config.withDefault(false)
        ))
      ) {
        yield* verifyFleetGuest(yield* HostShell, ports.guestCapacity);
      }

      const plan = yield* evalStack(nest, (stack) => Plan.make(stack), {
        stage,
      }).pipe(adopt(true));

      yield* qualifyRecoveryPlan(plan);
      const summary = Plan.describePlan(plan);

      const actions = Object.values(summary.resources).map(
        (resource) => resource.action
      );

      yield* qualifyPlanActions(summary.resources);

      yield* Effect.log(
        JSON.stringify({
          actions,
          noop: actions.every((entry) => entry === "noop"),
          resources: summary.resources.map((row) => ({
            ...row,
            recovery: isDeferredAdoption(plan, row.fqn)
              ? "deferred-adoption"
              : row.action,
          })),
        })
      );

      return yield* Effect.void;
    }

    return yield* deployNest(action, stage, payload, ports);
  }).pipe(
    observeShipDeploy(action === "deploy"),
    provideFreshArtifactStore,
    Effect.provide(
      Layer.mergeAll(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, AuthProvidersLive),
        FetchHttpClient.layer,
        connection.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              AuthProvidersLive
            )
          )
        ),
        Layer.mergeAll(
          AlchemyContextLive,
          localState(),
          layerNonInteractive()
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              AuthProvidersLive
            )
          )
        )
      )
    )
  );

export const deploymentMarker = Effect.fn("Alarm.readDeployMarker")(
  function* readAlarmDeployMarker(path: string) {
    const bytes = yield* (yield* HostShell).read(path);

    if (bytes === undefined) {
      return null;
    }

    return yield* Schema.decodeEffect(Schema.fromJsonString(DeployMarker))(
      new TextDecoder().decode(bytes)
    );
  }
);

export const readAlarmDeployMarker = (path: string) =>
  deploymentMarker(path).pipe(
    Effect.provide(
      connection.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            AuthProvidersLive
          )
        )
      )
    ),
    Effect.timeout("10 seconds"),
    Effect.mapError(
      () => new FleetError({ reason: "Live deployment marker unavailable" })
    )
  );

export const readAlarmWindowReceipts = (markerPath: string) =>
  Effect.gen(function* liveWindowReceipts() {
    return yield* readWindowReceipts(yield* HostShell, markerPath);
  }).pipe(
    Effect.provide(
      connection.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            AuthProvidersLive
          )
        )
      )
    ),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed((): readonly (typeof WindowReceipt.Type)[] => [])
  );

export const healthDigest = (previous?: string, config?: StageConfigValue) =>
  Effect.gen(function* collectNestHealth() {
    const stage = yield* stageName;

    const prior =
      previous === undefined
        ? undefined
        : yield* Schema.decodeEffect(DigestJson)(previous).pipe(
            Effect.mapError(() => refuse("Previous digest is malformed"))
          );

    const host = yield* (yield* Host).node(
      yield* Config.String("RAT_KING_LIVE_NODE")
    );

    const mirror = yield* Config.option(Config.String("RAT_KING_CELLS_MIRROR"));

    const archiveRoot = yield* Config.option(
      Config.String("RAT_KING_BACKUP_ARCHIVE_ROOT")
    );

    const collected = yield* collectHealth(
      yield* HostShell,
      {
        backupRoot: yield* Config.String("RAT_KING_BACKUP_ROOT"),
        bucket: yield* Config.String("RAT_KING_BUCKET").pipe(
          Config.withDefault("rat-king-cells")
        ),
        dataRoot: host.dataRoot,
        healthUrl: `${workerUrl(stage, host)}/.well-known/celld/health`,
        home: host.home,
        mirrorRoot: Option.isSome(mirror)
          ? yield* Config.String("RAT_KING_MIRROR_ROOT")
          : undefined,
        publicIPv4: workerIPv4(stage, host),
        sidecar: yield* Config.Boolean("RAT_KING_CLAUDE_SIDECAR").pipe(
          Config.withDefault(false)
        ),
        splitDisks: Option.isSome(archiveRoot),
        weeklyDrill: config?.restoreDrill?.weekly !== undefined,
      },
      prior?.stopMemory
    );

    const bytes = yield* Config.Int("RAT_KING_HEALTH_BYTE_GROWTH").pipe(
      Config.withDefault(defaultGrowthLimits.bytes)
    );

    if (bytes <= 0) {
      return yield* refuse("RAT_KING_HEALTH_BYTE_GROWTH must be above 0");
    }

    const digest = digestFrom(collected, prior, {
      ...defaultGrowthLimits,
      bytes,
    });

    return config === undefined
      ? digest
      : yield* withAlarmHeartbeat(config, digest);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, AuthProvidersLive),
        FetchHttpClient.layer,
        connection.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              AuthProvidersLive
            )
          )
        )
      )
    )
  );

export const mailboxStatus = Effect.gen(function* readMailboxStatus() {
  const stage = yield* stageName;

  const host = yield* (yield* Host).node(
    yield* Config.String("RAT_KING_LIVE_NODE")
  );

  const response = yield* (yield* HttpClient.HttpClient).get(
    `${workerUrl(stage, host)}/.well-known/celld/health`
  );

  return response.status;
}).pipe(
  Effect.timeout("10 seconds"),
  Effect.provide(
    Layer.mergeAll(
      FetchHttpClient.layer,
      inventoryLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            AuthProvidersLive
          )
        )
      )
    )
  ),
  Effect.mapError(() => new FleetError({ reason: "Mailbox health unreadable" }))
);

export const recoverStorage = Effect.gen(function* recoverNestStorage() {
  const stage = yield* stageName;

  const host = yield* (yield* Host).node(
    yield* Config.String("RAT_KING_LIVE_NODE")
  );

  const client = yield* HttpClient.HttpClient;

  const healthy = client
    .get(`${workerUrl(stage, host)}/.well-known/celld/health`)
    .pipe(
      Effect.map((response) => response.status === 200),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => false)
    );

  return yield* recoverStorageUnits(yield* HostShell, healthy);
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, AuthProvidersLive),
      FetchHttpClient.layer,
      connection.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            AuthProvidersLive
          )
        )
      )
    )
  ),
  Effect.mapError(
    () => new FleetError({ reason: "Storage recovery unavailable" })
  )
);
