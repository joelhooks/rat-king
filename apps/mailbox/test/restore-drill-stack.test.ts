import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { AuthProvidersLive } from "alchemy/Auth/Registry";
import { deploy } from "alchemy/Deploy";
import { layerNonInteractive } from "alchemy/Interaction";
import * as Provider from "alchemy/Provider";
import { InMemoryService, State } from "alchemy/State";
import {
  Cause,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Redacted,
  Schema,
} from "effect";
import { expect } from "vitest";

import { RuntimeFiles } from "../../../packages/alchemy-nest/src/agent-runtime-files.ts";
import { Deployment } from "../../../packages/alchemy-nest/src/deployment.ts";
import { makeFakeShell } from "../../../packages/alchemy-nest/src/fake-shell.ts";
import { textDigest } from "../../../packages/alchemy-nest/src/files.ts";
import { HostShell } from "../../../packages/alchemy-nest/src/host-shell.ts";
import { localExec } from "../../../packages/alchemy-nest/src/local-exec.ts";
import { SystemdUnitProvider } from "../../../packages/alchemy-nest/src/providers.ts";
import { SecretSource } from "../../../packages/alchemy-nest/src/secret-source.ts";
import {
  readUnit,
  reconcileUnit,
  renderUnit,
  UnitSchema,
} from "../../../packages/alchemy-nest/src/systemd.ts";
import { renderProviders } from "../../../packages/alchemy-nest/test/instance-render.ts";
import { mirrorHealth } from "../../../stacks/nest/mirror-health.ts";
import { mailboxManifest } from "../../../stacks/nest/prepared-manifest.ts";
import {
  restoreDrillService,
  restoreDrillTimer,
} from "../../../stacks/nest/restore-drill-units.ts";
import { nestStack } from "../../../stacks/nest/stack.ts";

const deployment = Provider.succeed(Deployment, {
  delete: () => Effect.void,
  list: () => Effect.succeed([]),
  read: ({ output }) => Effect.succeed(output),
  reconcile: ({ news }) => Effect.succeed({ ...news, sha256: "example" }),
});

const runtimeFiles = Provider.succeed(RuntimeFiles, {
  delete: () => Effect.void,
  list: () => Effect.succeed([]),
  read: ({ output }) => Effect.succeed(output),
  reconcile: () =>
    Effect.die("Fleet deployment must not start an agent runtime"),
});

const payload = {
  backup: "never execute backup fixture",
  cli: "never execute CLI fixture",
  commit: "a".repeat(40),
  manifest: mailboxManifest,
  restart: "never execute gate fixture",
  version: "0.0.1",
  worker: "never execute worker fixture",
};

const home = "/home/example";

const service = "rat-king-restore-drill.service";

const mirrorMode = (resume: boolean) => (resume ? "resume" : "seed");

const timer = "rat-king-restore-drill.timer";

const unitDirectory = `${home}/.config/systemd/user`;

const did = "did:web:example.invalid";

const weekly = {
  node: "/opt/example/bin/node",
  receipts: "/srv/example/receipts.jsonl",
  scratchParent: "/srv/example/scratch",
  source: "/srv/example/source",
  stageFile: "/srv/example/fleet.json",
};

it.effect(
  "nestStack applies fleet memory limits and only declares the opted-in restore timer without starting the drill",
  () =>
    Effect.gen(function* deployDrill() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped();

      const inventory = `${dir}/inventory.json`;

      const documents = `${dir}/documents.json`;

      yield* fs.writeFileString(
        inventory,
        JSON.stringify({
          domains: ["example.invalid"],
          hosts: ["example"],
          ips: ["192.0.2.1"],
          nodes: {
            example: {
              dataRoot: "/srv/example/data",
              home,
              ssh: "example.invalid",
              tailnetIPv4: "192.0.2.1",
            },
          },
          s3Credentials: {
            accessKey: "fixture-access",
            secretKey: "fixture-secret",
          },
          secretNames: ["example"],
          sites: ["example"],
        })
      );

      yield* fs.chmod(inventory, 0o600);

      yield* fs.writeFileString(
        documents,
        JSON.stringify([
          {
            authentication: [],
            id: did,
            keyAgreement: [],
            verificationMethod: [],
          },
        ])
      );

      const host = yield* makeFakeShell();

      const providers = Layer.mergeAll(
        renderProviders,
        SystemdUnitProvider().pipe(
          Layer.provide(Layer.succeed(HostShell, host.shell))
        ),
        deployment,
        runtimeFiles,
        Layer.succeed(SecretSource, {
          resolve: () => Effect.succeed(Redacted.make("example")),
        })
      );

      const saved: Parameters<typeof InMemoryService>[0] = {};
      const state = Layer.succeed(State, InMemoryService(saved));

      const stack = nestStack(undefined, payload, { providers, state });

      const run = (enabled: boolean, sliceMax?: string, resume = false) =>
        deploy({ stack, stage: "fixture" }).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              RATS_NEST_INSTANCE: inventory,
              RAT_KING_BACKUP_ROOT: "/srv/example/backup",
              RAT_KING_BUCKET_FSYNC: enabled ? String(!resume) : undefined,
              RAT_KING_CELLS_MIRROR: enabled ? mirrorMode(resume) : undefined,
              RAT_KING_DOCUMENTS: documents,
              RAT_KING_LIVE_NODE: "example",
              RAT_KING_MIRROR_ROOT: "/srv/example/mirror",
              RAT_KING_OPERATOR_DIDS: JSON.stringify([did]),
              RAT_KING_RESTORE_DRILL_WEEKLY: enabled
                ? JSON.stringify(weekly)
                : undefined,
              RAT_KING_SERVICE_DID: did,
              RAT_KING_SLICE_MEMORY_MAX: sliceMax,
              RAT_KING_STAGE: "fleet",
            })
          ),
          provideFreshArtifactStore,
          Effect.provide([state, AuthProvidersLive, layerNonInteractive()]),
          Effect.orDie
        );

      const refused = yield* run(false, "30064771071").pipe(
        Effect.sandbox,
        Effect.flip
      );

      expect(Cause.pretty(refused)).toContain(
        "FleetMemoryBudgetRefused: RAT_KING_SLICE_MEMORY_MAX=30064771071"
      );
      expect(yield* host.calls()).toHaveLength(0);

      yield* run(false, "28G");

      const unitText = (name: string) =>
        host.shell
          .read(`${unitDirectory}/${name}`)
          .pipe(Effect.map((bytes) => new TextDecoder().decode(bytes)));

      const weed = yield* unitText("rat-king-seaweedfs.service");

      const slice = yield* unitText("rat-king.slice");

      const backup = yield* unitText("rat-king-mailbox-backup.service");

      expect(weed).toContain("Slice=rat-king.slice\n");
      expect(backup).toContain("Slice=rat-king.slice\n");

      expect(weed).toContain("CPUQuota=300%\n");
      expect(slice).toContain("CPUQuota=500%\n");

      const celld = Object.values(saved)
        .flatMap((stages) => Object.values(stages))
        .flatMap((resources) => Object.entries(resources))
        .find(([fqn]) => fqn.endsWith("celld/node"))?.[1].props;

      expect(
        renderUnit(yield* Schema.decodeUnknownEffect(UnitSchema)(celld))
      ).toContain("MemoryHigh=16G\nMemoryMax=18G\n");
      expect(weed).toContain("MemoryHigh=12G\n");
      expect(weed).toContain("MemoryMax=14G\n");
      expect(backup).toContain("MemoryMax=4G\n");
      expect(slice).toContain("MemoryMax=28G\n");

      expect(
        yield* host.shell.stat(`${unitDirectory}/${service}`)
      ).toBeUndefined();

      expect(
        yield* host.shell.stat(`${unitDirectory}/${timer}`)
      ).toBeUndefined();

      const storage = [
        "rat-king-bucket-fsync.service",
        "rat-king-cells-mirror.service",
      ];

      for (const unit of storage) {
        expect(
          yield* host.shell.stat(`${unitDirectory}/${unit}`)
        ).toBeUndefined();
      }

      yield* run(true);

      const fsync = yield* unitText("rat-king-bucket-fsync.service");
      const mirror = yield* unitText("rat-king-cells-mirror.service");

      expect(fsync).toContain(
        '127.0.0.1:19333 127.0.0.1:18888 "rat-king-cells" true'
      );
      expect(fsync).toContain("PartOf=rat-king-seaweedfs.service");
      expect(mirror).toContain(
        'seed "/srv/example/backup" "/srv/example/mirror"'
      );
      expect(mirror).not.toContain("-ignore404Error=false");

      yield* run(true, undefined, true);
      expect(yield* unitText("rat-king-bucket-fsync.service")).toContain(
        '"rat-king-cells" false'
      );
      expect(yield* unitText("rat-king-cells-mirror.service")).toContain(
        'resume "/srv/example/backup"'
      );

      if (process.platform === "linux") {
        const result = yield* (yield* localExec).exec([
          "python3",
          new URL("storage-unit-fixture.py", import.meta.url).pathname,
          mirrorHealth,
          fsync,
          yield* unitText("rat-king-bucket-fsync.service"),
          mirror,
          yield* unitText("rat-king-cells-mirror.service"),
        ]);

        expect(result.stdout).toBe("verified\n");
        expect(result.code).toBe(0);
      }

      const changes = yield* host.calls();

      for (const unit of storage) {
        expect(
          changes.some(
            ({ argv }) => argv.includes(unit) && argv.includes("restart")
          )
        ).toBe(true);
      }

      expect(yield* unitText("rat-king-seaweedfs.service")).toBe(weed);

      const timerState = yield* readUnit(
        host.shell,
        restoreDrillTimer(home, "fixture")
      );

      expect(timerState).toMatchObject({ active: true, enabled: true });

      const props = restoreDrillService({
        ...weekly,
        home,
        ready: "changed-backup-lock",
      });

      const previous = yield* readUnit(
        host.shell,
        restoreDrillService({ ...weekly, home, ready: textDigest("") })
      );

      expect(previous).toMatchObject({ active: false, enabled: false });

      const revised = yield* reconcileUnit(host.shell, props, previous, false);

      expect(revised.configSha256).not.toBe(previous?.configSha256);

      expect(revised).toMatchObject({ active: false, enabled: false });

      yield* run(false);

      for (const unit of storage) {
        expect(
          yield* host.shell.stat(`${unitDirectory}/${unit}`)
        ).toBeUndefined();
      }

      expect(JSON.stringify(saved)).not.toContain("replication.toml");
      const calls = yield* host.calls();

      expect(
        calls.some(
          ({ argv }) =>
            argv.includes(service) &&
            (argv.includes("start") || argv.includes("restart"))
        )
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
