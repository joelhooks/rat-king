/* oxlint-disable typescript/promise-function-async -- Effect's build adapter returns the subprocess-owned Promise. */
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
    (name = "DID_DOCUMENTS", text = "[]"),
    (name = "ISSUER_DID_TEMPLATE", text = "did:web:{agent}.example.invalid"),
    (name = "SERVICE_DID", text = "did:web:mail.example.invalid"),
  ],
  durableObjectNamespaces = [
    (className = "AuthTokens", enableSql = true, uniqueKey = "auth"),
    (className = "Issuer", enableSql = true, uniqueKey = "issuer"),
    (className = "Mailbox", enableSql = true, uniqueKey = "mailbox"),
  ],
  durableObjectStorage = (localDisk = "storage"),
);`;

const fixture = (entry: string) => {
  const entryPoint = `apps/mailbox/test/fixtures/${entry}.ts`;

  return () =>
    Effect.gen(function* admissionReadTest() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();

      yield* Effect.promise(() =>
        build({
          bundle: true,
          conditions: ["workerd", "worker", "browser"],
          define: {
            __BUNDLE_COMMIT__: '"fixture"',
            __BUNDLE_VERSION__: '"fixture"',
          },
          entryPoints: [entryPoint],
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
    }).pipe(Effect.provide(NodeServices.layer));
};

it.effect(
  "authenticated HTTP preserves opaque admission across send, deliver, ack and resend without a second hosted wake, and tells only our own names how far behind a reader is",
  fixture("admission-read-worker")
);

it.effect(
  "attention reads reach a real mailbox through authenticated XRPC",
  fixture("attention-rpc-worker")
);

it.effect(
  "active peer lookup forwards ordinary mailbox RPCs with their receiver",
  fixture("lookup-rpc-worker")
);
