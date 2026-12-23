import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem } from "effect";
import { constant } from "effect/Function";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "esbuild";

const configOf = (bindings: Readonly<Record<string, string>>) => {
  const texts = Object.entries({
    DID_DOCUMENTS: "[]",
    ISSUER_DID_TEMPLATE: "did:web:{agent}.pi.ratking-fleet.invalid",
    ISSUER_RESERVED: "[]",
    OPERATOR_DIDS: '["did:web:operator.example.invalid"]',
    SERVICE_DID: "did:web:mail.example.invalid",
    ...bindings,
  }).map(
    ([name, text]) => `    (name = "${name}", text = ${JSON.stringify(text)}),`
  );

  return `using Workerd = import "/workerd/workerd.capnp";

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
${texts.join("\n")}
  ],
  durableObjectNamespaces = [
    (className = "AuthTokens", enableSql = true, uniqueKey = "auth"),
    (className = "Issuer", enableSql = true, uniqueKey = "issuer"),
    (className = "Mailbox", enableSql = true, uniqueKey = "mailbox"),
  ],
  durableObjectStorage = (localDisk = "storage"),
);`;
};

export const runWorkerd = Effect.fn("Test.runWorkerd")(
  function* runWorkerd(
    fixture: string,
    bindings: Readonly<Record<string, string>> = {}
  ) {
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
          entryPoints: [`apps/mailbox/test/fixtures/${fixture}`],
          external: ["cloudflare:workers", "node:*"],
          format: "esm",
          outfile: `${root}/worker.mjs`,
          platform: "browser",
        })
      )
    );

    yield* fs.writeFileString(`${root}/config.capnp`, configOf(bindings));

    return Number(
      yield* spawner.exitCode(
        ChildProcess.make("workerd", ["test", "config.capnp"], {
          cwd: root,
          stderr: "inherit",
          stdout: "inherit",
        })
      )
    );
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);
