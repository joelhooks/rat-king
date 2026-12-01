import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { constant } from "effect/Function";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "esbuild";
import { expect } from "vitest";

const config = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (services = [
  (name = "mailbox", worker = .worker),
  (name = "storage", disk = (path = ".", writable = true)),
]);

const worker :Workerd.Worker = (
  modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
  compatibilityDate = "2026-10-02",
  bindings = [
    (name = "AUTH_TOKENS", durableObjectNamespace = (className = "AuthTokens")),
    (name = "ISSUER", durableObjectNamespace = (className = "Issuer")),
    (name = "MAILBOX", durableObjectNamespace = (className = "Mailbox")),
    (name = "DID_DOCUMENTS", text = "[]"),
    (name = "ISSUER_DID_TEMPLATE", text = "did:web:{agent}.pi.ratking-fleet.invalid"),
    (name = "ISSUER_RESERVED", text = "[]"),
    (name = "OPERATOR_DIDS", text = "[\\"did:web:operator.example.invalid\\"]"),
    (name = "SERVICE_DID", text = "did:web:mail.example.invalid"),
  ],
  durableObjectNamespaces = [
    (className = "AuthTokens", enableSql = true, uniqueKey = "auth"),
    (className = "Issuer", enableSql = true, uniqueKey = "issuer"),
    (className = "Mailbox", enableSql = true, uniqueKey = "mailbox"),
  ],
  durableObjectStorage = (localDisk = "storage"),
);`;

it.effect(
  "workerd tickets retire and restore a backfill-only DID; sends refuse while keys stay readable",
  () =>
    Effect.gen(function* exerciseWorker() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();

      yield* Effect.promise(
        constant(
          build({
            bundle: true,
            conditions: ["workerd", "worker", "browser"],
            define: {
              __BUNDLE_COMMIT__: '"fixture"',
              __BUNDLE_VERSION__: '"fixture"',
            },
            entryPoints: [
              "apps/mailbox/test/fixtures/directory-retire-worker.ts",
            ],
            external: ["cloudflare:workers", "node:*"],
            format: "esm",
            outfile: `${root}/worker.mjs`,
            platform: "browser",
          })
        )
      );

      yield* fs.writeFileString(`${root}/config.capnp`, config);

      const code = yield* spawner.exitCode(
        ChildProcess.make("workerd", ["test", "config.capnp"], {
          cwd: root,
          stderr: "inherit",
          stdout: "inherit",
        })
      );

      expect(Number(code)).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer))
);
