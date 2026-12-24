import { createRequire } from "node:module";

import { Effect, FileSystem, Option, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { hostedBindings, hostedVars } from "../../apps/mailbox/src/bindings.ts";
import { prepareDeployment } from "../../packages/alchemy-nest/src/deployment-build.ts";
import { GeneratedConfiguration } from "../../packages/alchemy-nest/src/deployment-config.ts";
import type { Inputs } from "./identities.ts";
import { MeasureError } from "./model.ts";

const workerd = Schema.decodeUnknownSync(
  Schema.Struct({ compatibilityDate: Schema.String, default: Schema.String })
)(createRequire(import.meta.url)("workerd"));

const quote = (value: string) => JSON.stringify(value);

export const workerdConfig = (input: {
  readonly configuration: typeof GeneratedConfiguration.Type;
  readonly compatibilityDate: string;
  readonly storage: string;
}) => {
  const objects = input.configuration.durable_objects.bindings;

  const bindings = [
    ...objects.map(
      (binding) =>
        `(name = ${quote(binding.name)}, durableObjectNamespace = (className = ${quote(binding.class_name)}))`
    ),
    '(name = "AGENT_IDENTITIES_CREDENTIAL", fromEnvironment = "AGENT_IDENTITIES_CREDENTIAL")',
    ...Object.entries(input.configuration.vars).map(
      ([name, value]) => `(name = ${quote(name)}, text = ${quote(value)})`
    ),
  ];

  const namespaces = objects.map(
    (binding) =>
      `(className = ${quote(binding.class_name)}, enableSql = true, uniqueKey = ${quote(binding.class_name)})`
  );

  const date =
    input.configuration.compatibility_date < input.compatibilityDate
      ? input.configuration.compatibility_date
      : input.compatibilityDate;

  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "storage", disk = (path = ${quote(input.storage)}, writable = true)),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);

const worker :Workerd.Worker = (
  modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
  compatibilityDate = ${quote(date)},
  bindings = [${bindings.join(", ")}],
  durableObjectNamespaces = [${namespaces.join(", ")}],
  durableObjectStorage = (localDisk = "storage"),
);
`;
};

const Listening = Schema.fromJsonString(
  Schema.Struct({
    event: Schema.Literal("listen"),
    port: Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 1 })),
  })
);

export const supervise = Effect.fn("Measure.supervise")(function* supervise(
  directory: string,
  inputs: typeof Inputs.Type
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const server = yield* spawner.spawn(
    ChildProcess.make(
      workerd.default,
      ["serve", "--experimental", "--control-fd=3", "config.capnp"],
      {
        additionalFds: { fd3: { type: "output" } },
        cwd: directory,
        env: { AGENT_IDENTITIES_CREDENTIAL: JSON.stringify([inputs.hosted]) },
        stderr: "ignore",
        stdin: "ignore",
        stdout: "ignore",
      }
    )
  );

  const { port } = yield* Effect.gen(function* listen() {
    const event = yield* server
      .getOutputFd(3)
      .pipe(Stream.decodeText, Stream.splitLines, Stream.runHead);

    if (Option.isNone(event)) {
      const code = yield* server.exitCode;

      return yield* new MeasureError({
        reason: `Local workerd exited with code ${code} before listening`,
      });
    }

    return yield* Schema.decodeEffect(Listening)(event.value);
  }).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new MeasureError({
            reason:
              "Local workerd did not report a listening port within 30 seconds",
          })
        ),
    }),
    Effect.tapErrorTag("MeasureError", (error) => Effect.logError(error.reason))
  );

  return `http://127.0.0.1:${port}`;
});

export const prepareLocal = Effect.fn("Measure.prepareLocal")(
  function* prepareLocal(
    inputs: typeof Inputs.Type,
    documents: string,
    views?: "names" | "replica" | "drill" | "rehearsal" | "standby"
  ) {
    const path = yield* Path.Path;

    const entrypoint = path.resolve(
      import.meta.dirname,
      {
        drill: "../../apps/mailbox/src/hosted-worker.ts",
        names: "../../apps/mailbox/src/hosted-worker.ts",
        rehearsal: "../../apps/mailbox/src/replica-rehearsal.ts",
        replica: "../../apps/mailbox/test/fixtures/replica-worker.ts",
        standby: "../../apps/mailbox/src/replica-worker.ts",
      }[views ?? "drill"]
    );

    const vars = hostedVars({
      bundleDocuments: true,
      documents,
      gatewayModel: "",
      gatewayUrl: "",
      hostedDid: inputs.hosted.did,
      model: "faux",
      serviceDid: inputs.service.did,
      sidecar: false,
    });

    if (views === "names") {
      Object.assign(vars, { NAME_STATE_VIEWS: views });
    }

    const prepared = yield* prepareDeployment(entrypoint, hostedBindings, {
      commit: "local",
      documents,
      vars,
      version: "local",
    }).pipe(
      Effect.mapError(
        () => new MeasureError({ reason: "Hosted bundle build failed" })
      )
    );

    const configuration = yield* Schema.decodeEffect(
      Schema.fromJsonString(GeneratedConfiguration)
    )(prepared.configuration).pipe(
      Effect.mapError(
        () => new MeasureError({ reason: "Invalid generated configuration" })
      )
    );

    return Effect.fn("Measure.launchLocal")(function* launchLocal(
      sharedStorage?: string
    ) {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const storage = sharedStorage ?? path.join(directory, "storage");

      yield* fs.makeDirectory(storage, { recursive: true });
      yield* fs.writeFileString(
        path.join(directory, "worker.mjs"),
        prepared.bundle
      );
      yield* fs.writeFileString(
        path.join(directory, "config.capnp"),
        workerdConfig({
          compatibilityDate: workerd.compatibilityDate,
          configuration,
          storage,
        })
      );

      return yield* supervise(directory, inputs);
    });
  }
);

export const serveLocal = Effect.fn("Measure.serveLocal")(function* serveLocal(
  inputs: typeof Inputs.Type,
  documents: string,
  views?: Parameters<typeof prepareLocal>[2],
  sharedStorage?: string
) {
  const launch = yield* prepareLocal(inputs, documents, views);

  return yield* launch(sharedStorage);
});
