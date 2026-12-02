/* oxlint-disable typescript/promise-function-async -- Lazy bundle setup for Effect. */
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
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
    (name = "OPERATOR_DIDS", text = "[\\"did:web:operator.example.invalid\\",\\"did:plc:syntheticoperator\\"]"),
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
  "signed lookup evidence runs at the real wire and DO boundaries",
  () =>
    Effect.gen(function* runWorker() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();

      yield* Effect.promise(() =>
        build({
          bundle: true,
          conditions: ["workerd", "worker", "browser"],
          define: {
            __BUNDLE_COMMIT__: '"0123456789abcdef0123456789abcdef01234567"',
            __BUNDLE_VERSION__: '"fixture"',
          },
          entryPoints: ["apps/mailbox/test/fixtures/peer-lookup-worker.ts"],
          external: ["cloudflare:workers", "node:*"],
          format: "esm",
          outfile: `${root}/worker.mjs`,
          platform: "browser",
        })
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
