import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { noopSession } from "alchemy/Report";
import { ConfigProvider, Effect, FileSystem, Layer, Option } from "effect";
import { layerWebCrypto } from "effect/crypto/SecureRandom";
import { FetchHttpClient } from "effect/http";
import { expect, vi } from "vitest";

import { Deployment } from "../../../packages/alchemy-nest/src/deployment.ts";
import {
  celldVersion,
  deployReceipt,
  nodeState,
} from "../../../packages/alchemy-nest/test/instance-worker-model.ts";
import { nestProviders } from "../../../stacks/nest/nest-providers.ts";
import { readStoreSync } from "../../../stacks/nest/store-sync.ts";

const sha = "c".repeat(40);

const identity = { commit: sha, version: "1" };

const host = {
  celld: `printf 'celld %s\\n' "$1" >> "$WIRING_CALLS"
printf '%s' '${JSON.stringify(deployReceipt(celldVersion))}'`,
  curl: `printf '%s' '${JSON.stringify(nodeState(celldVersion, 1))}'`,
  ssh: `for last; do :; done
case "$last" in *"uname -s; id -u"*) printf 'Linux\\n1000\\n'; exit 0 ;; esac
eval "$last"`,
  sync: `printf 'sync %s\\n' "$*" >> "$WIRING_CALLS"`,
};

const standInHost = (root: string) =>
  Effect.gen(function* standIn() {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${root}/bin`);

    for (const [name, body] of Object.entries(host)) {
      yield* fs.writeFileString(`${root}/bin/${name}`, `#!/bin/sh\n${body}\n`);
      yield* fs.chmod(`${root}/bin/${name}`, 0o700);
    }

    const saved = process.env.PATH;

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.PATH = `${root}/bin:${saved ?? ""}`;
        process.env.WIRING_CALLS = `${root}/calls`;
      }),
      () =>
        Effect.sync(() => {
          process.env.PATH = saved;
          delete process.env.WIRING_CALLS;
        })
    );
  });

const fleetRelease = (root: string, events: string) =>
  Effect.gen(function* release() {
    const provider = yield* Deployment.Provider;
    const configurationRoot = `${root}/home/.config/rat-king`;

    yield* provider.reconcile({
      bindings: [],
      fqn: "worker",
      id: "worker",
      instanceId: "worker",
      news: {
        ...identity,
        binary: `${root}/bin/celld`,
        bundle: "export default {};",
        configuration: JSON.stringify({
          compatibility_date: "2026-10-04",
          compatibility_flags: [],
          durable_objects: { bindings: [] },
          main: "worker.mjs",
          migrations: [],
          name: "example-worker",
          no_bundle: true,
          vars: {},
        }),
        directory: `${configurationRoot}/mailbox-deployment`,
        environmentFile: `${configurationRoot}/celld.env`,
        internalUrl: "http://127.0.0.1:18788",
        workerUrl: "http://203.0.113.10:18787",
      },
      olds: undefined,
      output: undefined,
      session: noopSession,
    });
  }).pipe(
    Effect.provide(
      nestProviders().providers.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              RATS_NEST_INSTANCE: `${root}/instance.json`,
              RAT_KING_LIVE_NODE: "example",
              RAT_KING_SHIP_ATTEMPT: JSON.stringify({
                events,
                restart: {
                  lock: "/lock",
                  marker: "/marker",
                  unit: "celld.service",
                  units: ["celld.service"],
                },
                sha,
              }),
              RAT_KING_STAGE: "fleet",
            })
          )
        ),
        Layer.provideMerge(layerWebCrypto)
      )
    ),
    Effect.provideService(
      FetchHttpClient.Fetch,
      vi.fn<typeof fetch>().mockResolvedValue(Response.json(identity))
    )
  );

it.effect(
  "a fleet release built from the live wiring publishes the Worker, then syncs the store's folder once, and records it",
  () =>
    Effect.gen(function* liveWiring() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const events = `${root}/restart-events.jsonl`;
      const configurationRoot = `${root}/home/.config/rat-king`;
      yield* standInHost(root);
      yield* fs.makeDirectory(configurationRoot, { recursive: true });
      yield* fs.writeFileString(`${configurationRoot}/celld.env`, "");
      yield* fs.writeFileString(
        `${root}/instance.json`,
        JSON.stringify({
          domains: ["example.invalid"],
          hosts: ["example"],
          ips: ["203.0.113.10"],
          nodes: {
            example: {
              dataRoot: `${root}/data`,
              home: `${root}/home`,
              ssh: "example",
              tailnetIPv4: "203.0.113.10",
            },
          },
          secretNames: ["example"],
          sites: ["example"],
        }),
        { mode: 0o600 }
      );

      yield* fleetRelease(root, events);

      expect(yield* fs.readFileString(`${root}/calls`)).toBe(
        `celld deploy\nsync -f ${root}/data/seaweedfs\n`
      );
      expect(Option.getOrThrow(yield* readStoreSync(events)).outcome).toBe(
        "synced"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
