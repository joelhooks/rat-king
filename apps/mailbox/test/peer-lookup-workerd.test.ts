/* oxlint-disable typescript/promise-function-async -- Lazy bundle setup for Effect. */
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "esbuild";
import { expect } from "vitest";

import { bindings } from "../src/mailbox-declaration.ts";

const config = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (services = [
  (name = "mailbox", worker = .worker),
  (name = "storage", disk = (path = ".", writable = true)),
]);

const worker :Workerd.Worker = (
  modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
  compatibilityDate = ${JSON.stringify(bindings.compatibility_date)},
  compatibilityFlags = ${JSON.stringify(bindings.compatibility_flags)},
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

const mutate = (source: string, point: string, replacement: string) => {
  expect(source.split(point)).toHaveLength(2);

  return source.replace(point, replacement);
};

const runFixture = (entry: string) => {
  const entryPoint = `apps/mailbox/test/fixtures/${entry}.ts`;

  return () =>
    Effect.gen(function* runWorker() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();

      const workerSource = yield* fs.readFileString(
        "apps/mailbox/src/worker.ts"
      );

      const probePoint =
        "return yield* peerResponse(request, url, peerEnv, issuer, scope, tagged);";

      const localDocumentPoint = "private readRegisteredDocument() {";

      const localReachWorker = mutate(
        workerSource,
        localDocumentPoint,
        `${localDocumentPoint}
        if (this.ctx.id.name === "did:web:transit.example.invalid") {
          this.env.MAILBOX.getByName("did:web:transitive-dispatch.example.invalid");
        }
      `
      );

      const faultedWorker = mutate(
        localReachWorker,
        probePoint,
        `
        if (tagged?.observation.candidate === "did:web:worker-dispatch.example.invalid") {
          const mixedCase = "did:web:WORKER-DISPATCH.example.invalid";
          const id = peerEnv.MAILBOX.idFromName(mixedCase);
          peerEnv.MAILBOX.get(peerEnv.MAILBOX.idFromString(id.toString()));
        }
        if (tagged?.observation.candidate === "did:web:worker-id-dispatch.example.invalid") {
          const id = env.MAILBOX.idFromName(tagged.observation.candidate);
          peerEnv.MAILBOX.get(id);
        }
        if (tagged?.observation.candidate === "did:web:worker-string-id-dispatch.example.invalid") {
          const id = env.MAILBOX.idFromName(tagged.observation.candidate);
          peerEnv.MAILBOX.idFromString(id.toString());
        }
        if (tagged?.observation.candidate === "did:web:unknown-mailbox-id.example.invalid") {
          peerEnv.MAILBOX.get(peerEnv.MAILBOX.newUniqueId());
        }
        if (tagged?.observation.candidate === "did:web:agent-dispatch.example.invalid") {
          const id = env.AGENT.idFromName(tagged.observation.candidate);
          const fromId = env.AGENT.idFromString(id.toString());
          yield* Effect.promise(() => peerEnv.AGENT.get(fromId).wake());
        }
        ${probePoint}
      `
      );

      const documentsSource = yield* fs.readFileString(
        "apps/mailbox/src/documents.ts"
      );

      const memoPoint =
        "if (yield* cachedBootstrap(memo, directory, env.NAME_STATE_VIEWS, trace))";

      const forcedMemo = mutate(
        documentsSource,
        memoPoint,
        `
        if (peer === "did:web:bootstrap-memo.example.invalid") {
          memo.views.set(JSON.stringify(env.NAME_STATE_VIEWS ?? null), Number.MAX_SAFE_INTEGER);
        }
        ${memoPoint}
      `
      );

      const issuerSource = yield* fs.readFileString(
        "apps/mailbox/src/issuer-object.ts"
      );

      const readPoint =
        "IssuerStore.use((store) => store.readPeer(did, refreshCutover)).pipe(";

      const faultedRead = mutate(
        issuerSource,
        readPoint,
        `${readPoint}
        Effect.tap(() => did === "did:web:issuer-dispatch.example.invalid"
          ? Effect.promise(() => this.env.MAILBOX.getByName(did).registeredDocument())
          : Effect.void),
        Effect.tap(() => did === "did:web:transitive-dispatch.example.invalid"
          ? Effect.promise(() => this.env.MAILBOX.getByName("did:web:transit.example.invalid").registeredDocument())
          : Effect.void),
      `
      );

      const bootstrapPoint =
        "  observeDirectoryBootstrap(candidate: string, configured?: string) {";

      const faultedBootstrap = mutate(
        faultedRead,
        bootstrapPoint,
        `${bootstrapPoint}
          if (candidate === "did:web:issuer-bootstrap-dispatch.example.invalid") {
            return this.observeLookup(candidate, () => {
              this.mailboxCapturedBeforeScope.idFromName(candidate);
              return this.directoryBootstrap(configured);
            });
          }`
      );

      const documentPoint =
        "  observeDirectoryDocument(candidate: string, did: string) {";

      const faultedDocument = mutate(
        faultedBootstrap,
        documentPoint,
        `${documentPoint}
          if (candidate === "did:web:issuer-document-dispatch.example.invalid") {
            return this.observeLookup(candidate, () => {
              this.env.MAILBOX.idFromName(did);
              return this.directoryDocument(did);
            });
          }`
      );

      const capturePoint = "this.lookupScope = scope;";

      const faultedIssuer = mutate(
        faultedDocument,
        capturePoint,
        `${capturePoint} this.mailboxCapturedBeforeScope = this.env.MAILBOX;`
      );

      const controls = new Map([
        ["/apps/mailbox/src/worker.ts", faultedWorker],
        ["/apps/mailbox/src/documents.ts", forcedMemo],
        ["/apps/mailbox/src/issuer-object.ts", faultedIssuer],
      ]);

      yield* Effect.promise(() =>
        build({
          bundle: true,
          conditions: ["workerd", "worker", "browser"],
          define: {
            __BUNDLE_COMMIT__: '"0123456789abcdef0123456789abcdef01234567"',
            __BUNDLE_VERSION__: '"fixture"',
          },
          entryPoints: [entryPoint],
          external: ["cloudflare:workers", "node:*"],
          format: "esm",
          outfile: `${root}/worker.mjs`,
          platform: "browser",
          plugins:
            entry === "mailbox-open-worker"
              ? []
              : [
                  {
                    name: "real-binding-reach-and-isolated-memo-controls",
                    setup: (builder) => {
                      builder.onLoad(
                        {
                          filter:
                            // oxlint-disable-next-line eslint/require-unicode-regexp -- esbuild passes the filter to Go RE2, which rejects the JavaScript u flag.
                            /\/apps\/mailbox\/src\/worker\.ts$|\/apps\/mailbox\/src\/documents\.ts$|\/apps\/mailbox\/src\/issuer-object\.ts$/,
                        },
                        (args) => ({
                          contents:
                            [...controls].find(([suffix]) =>
                              args.path.endsWith(suffix)
                            )?.[1] ?? "",
                          loader: "ts",
                          resolveDir: args.path.slice(
                            0,
                            args.path.lastIndexOf("/")
                          ),
                        })
                      );
                    },
                  },
                ],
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
  "signed lookup evidence runs at the real wire and DO boundaries",
  runFixture("peer-lookup-worker"),
  75_000
);

it.effect(
  "intentional change: issuer document dispatch no longer wakes idle cells; opening stranded cells repairs alarms and write errors keep their status",
  runFixture("mailbox-open-worker"),
  75_000
);
