import { Resource } from "alchemy";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Effect, Ref, Result, Schedule, Schema } from "effect";
import { HttpClient } from "effect/http";

import { absent } from "./absent.ts";
import { ownedPath } from "./adoption.ts";
import { deploymentDeleteRoot } from "./delete-custody.ts";
import {
  DeploymentError,
  GeneratedConfiguration,
} from "./deployment-config.ts";
import { AbsolutePath, digest, textDigest } from "./files.ts";
import { HostShell, must } from "./host-shell.ts";
import type { Interface } from "./host-shell.ts";
import { deleteDirectory } from "./instance-files.ts";
import { shellQuote } from "./ssh.ts";

export interface DeploymentProps {
  readonly bundle: string;
  readonly configuration: string;
  readonly version: string;
  readonly commit: string;
  readonly directory: string;
  readonly binary: string;
  readonly environmentFile: string;
  readonly internalUrl: string;
  readonly workerUrl: string;
  readonly bindingsFile?: string;
  readonly secretNames?: readonly string[];
}

export interface DeploymentAttributes extends DeploymentProps {
  readonly sha256: string;
}

export type DeploymentResource = Resource<
  "Celld.Deployment",
  DeploymentProps,
  DeploymentAttributes
>;

export const Deployment = Resource<DeploymentResource>("Celld.Deployment");

export const bindingConfigurationScript = String.raw`
import json, pathlib, stat, sys
try:
    directory, binding = map(pathlib.Path, sys.argv[1:3])
    for path in [directory, binding, directory/"wrangler.public.json", directory/"wrangler.json"]:
        if any(part.is_symlink() for part in [path, *path.parents]):
            raise ValueError()
    if stat.S_IMODE(binding.stat().st_mode) != 0o600:
        raise ValueError()
    config = json.loads((directory/"wrangler.public.json").read_text())
    secrets = json.loads(binding.read_text())
    allowed = {"AGENT_IDENTITIES_CREDENTIAL", "MODEL_GATEWAY_CREDENTIAL", "CLAUDE_SIDECAR_CREDENTIAL"}
    if not secrets or not set(secrets).issubset(allowed) or set(secrets).intersection(config["vars"]):
        raise ValueError()
    config["vars"].update(secrets)
    target = directory/"wrangler.json"
    target.touch(mode=0o600, exist_ok=True)
    target.chmod(0o600)
    target.write_text(json.dumps(config))
except Exception:
    print("Private binding generation refused", file=sys.stderr)
    sys.exit(1)
`;

const defaultSecretNames = [
  "AGENT_IDENTITIES_CREDENTIAL",
  "MODEL_GATEWAY_CREDENTIAL",
  "CLAUDE_SIDECAR_CREDENTIAL",
];

const SecretNames = Schema.Array(
  Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/u))
);

const usesDefaultSecretNames = (names: readonly string[] | undefined) =>
  names === undefined ||
  (names.length === defaultSecretNames.length &&
    defaultSecretNames.every((name) => names.includes(name)));

export const bindingConfigurationScriptFor = (
  secretNames?: readonly string[]
) =>
  usesDefaultSecretNames(secretNames)
    ? bindingConfigurationScript
    : bindingConfigurationScript.replace(
        / {4}allowed = \{[^\n]*\}/u,
        `    allowed = set(json.loads(${JSON.stringify(JSON.stringify(secretNames))}))`
      );

const identity = Schema.Struct({
  commit: Schema.String,
  version: Schema.String,
});

const pointerPollAndBuildBudget = "75 seconds";

const versionBudget = "15 seconds";

const deployReceipt = Schema.fromJsonString(
  Schema.Struct({
    dry_run: Schema.Literal(false),
    version: Schema.NonEmptyString,
    worker: Schema.NonEmptyString,
  })
);

const nodeDeployment = Schema.Struct({
  prefix: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
});

const nodeState = Schema.fromJsonString(
  Schema.Struct({
    deployment: nodeDeployment,
  })
);

const fingerprint = (props: DeploymentProps) => {
  const values: (string | readonly string[] | undefined)[] = [
    props.bundle,
    props.configuration,
    props.version,
    props.commit,
    props.directory,
    props.binary,
    props.environmentFile,
    props.internalUrl,
    props.workerUrl,
    props.bindingsFile,
  ];

  if (
    props.secretNames !== undefined &&
    !usesDefaultSecretNames(props.secretNames)
  ) {
    values.push(props.secretNames.toSorted());
  }

  return textDigest(JSON.stringify(values));
};

const validate = Effect.fn("Celld.Deployment.validate")(function* validate(
  props: DeploymentProps
) {
  yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(GeneratedConfiguration),
    { onExcessProperty: "error" }
  )(props.configuration).pipe(
    Effect.mapError(
      () =>
        new DeploymentError({
          reason: "Invalid generated deployment configuration",
        })
    )
  );

  if (props.secretNames !== undefined) {
    yield* Schema.decodeEffect(SecretNames)(props.secretNames).pipe(
      Effect.mapError(
        () => new DeploymentError({ reason: "Invalid deployment secret names" })
      )
    );
  }

  for (const path of [props.directory, props.binary, props.environmentFile]) {
    yield* Schema.decodeEffect(AbsolutePath)(path);
  }

  if (props.bindingsFile !== undefined) {
    yield* Schema.decodeEffect(AbsolutePath)(props.bindingsFile);
  }

  const internal = yield* Effect.try({
    catch: () =>
      new DeploymentError({ reason: "Invalid internal listener URL" }),
    try: () => new URL(props.internalUrl),
  });

  if (
    internal.protocol !== "http:" ||
    internal.hostname !== "127.0.0.1" ||
    internal.pathname !== "/"
  ) {
    return yield* new DeploymentError({
      reason: "Deployment readback must use the loopback operator listener",
    });
  }

  return yield* Effect.void;
});

export const deleteDeployment = Effect.fn("Celld.Deployment.delete")(
  function* remove(
    shell: Interface,
    input: {
      readonly olds?: Partial<DeploymentProps>;
      readonly output?: Pick<DeploymentAttributes, "directory">;
    }
  ) {
    if (input.output === undefined) {
      return yield* Effect.void;
    }

    const root = deploymentDeleteRoot(shell, input.output.directory);

    if (root === undefined) {
      return yield* new DeploymentError({
        reason: "Deployment delete escapes owned configuration",
      });
    }

    return yield* deleteDirectory(shell, {
      mode: 0o700,
      path: input.output.directory,
      purgeRoot: root,
    });
  }
);

export const DeploymentProvider = () =>
  Provider.effect(
    Deployment,
    Effect.gen(function* makeDeploymentProvider() {
      const shell = yield* HostShell;
      const http = yield* HttpClient.HttpClient;

      const askVersion = Effect.fn("Celld.Deployment.askVersion")(function* ask(
        props: DeploymentProps
      ) {
        const response = yield* http.get(
          new URL("/.well-known/rat-king/version", props.workerUrl).href
        );

        if (response.status !== 200) {
          return yield* new DeploymentError({
            reason: "Version readback failed",
          });
        }

        const current = Schema.decodeEffect(Schema.fromJsonString(identity))(
          yield* response.text
        );

        const decoded = yield* current.pipe(Effect.result);

        if (Result.isFailure(decoded)) {
          return false;
        }

        const observed = decoded.success;

        if (
          observed.version !== props.version ||
          observed.commit !== props.commit
        ) {
          return yield* new DeploymentError({
            reason: `Worker identity mismatch: observed version ${JSON.stringify(observed.version)}, commit ${JSON.stringify(observed.commit)}`,
          });
        }

        return true;
      });

      const version = (props: DeploymentProps) =>
        askVersion(props).pipe(
          Effect.timeoutOrElse({
            duration: versionBudget,
            orElse: () =>
              Effect.fail(
                new DeploymentError({
                  reason: `Worker did not answer its version request within ${versionBudget}`,
                })
              ),
          })
        );

      const serving = Effect.fn("Celld.Deployment.serving")(function* serving(
        props: DeploymentProps
      ) {
        const answer = yield* version(props).pipe(Effect.result);

        return Result.isSuccess(answer) && answer.success;
      });

      const waitForAdoption = Effect.fn("Celld.Deployment.waitForAdoption")(
        function* waitForAdoption(
          props: DeploymentProps,
          receipt: typeof deployReceipt.Type
        ) {
          const prefix = `deploy/${receipt.worker}/${receipt.version}`;

          const lastObserved = yield* Ref.make<
            typeof nodeDeployment.Type | null
          >(null);

          const lastVerification = yield* Ref.make("node state not yet read");

          const probe = Effect.gen(function* probe() {
            const stdout = yield* must(shell, [
              "curl",
              "--fail",
              "--silent",
              "--show-error",
              "--noproxy",
              "*",
              "--max-time",
              "5",
              new URL("/state", props.internalUrl).href,
            ]).pipe(
              Effect.mapError(
                () =>
                  new DeploymentError({ reason: "Node /state request failed" })
              )
            );

            const { deployment } = yield* Schema.decodeEffect(nodeState)(
              stdout
            ).pipe(
              Effect.mapError(
                () =>
                  new DeploymentError({
                    reason: "Malformed node /state response",
                  })
              )
            );

            yield* Ref.set(lastObserved, deployment);

            if (
              deployment.version !== receipt.version ||
              deployment.prefix !== prefix
            ) {
              return yield* new DeploymentError({
                reason: "celld has not adopted the published deployment",
              });
            }

            const verified = yield* version(props).pipe(
              Effect.catchTag("HttpClientError", () =>
                Effect.fail(
                  new DeploymentError({
                    reason: "Worker version request or body read failed",
                  })
                )
              )
            );

            if (!verified) {
              return yield* new DeploymentError({
                reason: "Worker response has no valid version identity",
              });
            }

            return yield* Effect.void;
          });

          yield* probe.pipe(
            Effect.tapError((error) => Ref.set(lastVerification, error.reason)),
            Effect.retry(Schedule.spaced("1 second")),
            Effect.timeoutOrElse({
              duration: pointerPollAndBuildBudget,
              orElse: () =>
                Effect.all([
                  Ref.get(lastObserved),
                  Ref.get(lastVerification),
                ]).pipe(
                  Effect.flatMap(([observed, verification]) => {
                    const actual =
                      observed === null
                        ? "unavailable"
                        : `${observed.version} (${observed.prefix})`;

                    return Effect.fail(
                      new DeploymentError({
                        reason: `Deployment readback timed out: expected celld version ${receipt.version} (${prefix}), last observed ${actual}; expected worker version ${JSON.stringify(props.version)}, commit ${JSON.stringify(props.commit)}; last verification: ${verification}`,
                      })
                    );
                  })
                ),
            })
          );
        }
      );

      const installed = Effect.fn("Celld.Deployment.installed")(
        function* installed(props: DeploymentProps) {
          const bundleMode = yield* shell.stat(`${props.directory}/worker.mjs`);

          const configurationMode = yield* shell.stat(
            `${props.directory}/${props.bindingsFile === undefined ? "wrangler.json" : "wrangler.public.json"}`
          );

          const bundle = yield* shell.read(`${props.directory}/worker.mjs`);

          const configuration = yield* shell.read(
            `${props.directory}/${props.bindingsFile === undefined ? "wrangler.json" : "wrangler.public.json"}`
          );

          return (
            bundleMode?.mode === 0o600 &&
            configurationMode?.mode === 0o600 &&
            bundle !== undefined &&
            configuration !== undefined &&
            digest(bundle) === textDigest(props.bundle) &&
            digest(configuration) === textDigest(props.configuration)
          );
        }
      );

      return Deployment.Provider.of({
        delete: ({ olds, output }) => deleteDeployment(shell, { olds, output }),
        diff: Effect.fn("Celld.Deployment.diff")(function* diff({
          news,
          output,
        }) {
          if (!isResolved(news)) {
            return absent;
          }

          yield* validate(news);

          if (output !== undefined && output.directory !== news.directory) {
            return { action: "replace" };
          }

          if (
            output === undefined ||
            output.sha256 !== fingerprint(news) ||
            !(yield* installed(news))
          ) {
            return { action: "update" };
          }

          return { action: (yield* serving(news)) ? "noop" : "update" };
        }),
        list: () => Effect.succeed([]),
        read: Effect.fn("Celld.Deployment.read")(function* read({
          olds,
          output,
        }) {
          if (olds === undefined) {
            return output === undefined
              ? absent
              : yield* new DeploymentError({
                  reason: "Recorded deployment output requires previous props",
                });
          }

          const valid = yield* validate(olds).pipe(Effect.result);

          if (Result.isFailure(valid)) {
            return output === undefined ? absent : yield* valid.failure;
          }

          if (!(yield* installed(olds))) {
            if (
              output === undefined &&
              (yield* shell.stat(olds.directory)) !== undefined
            ) {
              return yield* new DeploymentError({
                reason: "Only the exact declared deployment may be adopted",
              });
            }

            return absent;
          }

          const answer = yield* version(olds).pipe(Effect.result);

          if (Result.isSuccess(answer) && !answer.success) {
            return absent;
          }

          if (output !== undefined) {
            return output;
          }

          const attrs = { ...olds, sha256: fingerprint(olds) };

          if (!(yield* ownedPath(shell, olds.directory))) {
            return Unowned(attrs);
          }

          const directory = yield* shell.stat(olds.directory);
          const bundle = yield* shell.stat(`${olds.directory}/worker.mjs`);

          const config = yield* shell.stat(
            `${olds.directory}/${olds.bindingsFile === undefined ? "wrangler.json" : "wrangler.public.json"}`
          );

          if (
            directory?.mode !== 0o700 ||
            bundle?.mode !== 0o600 ||
            config?.mode !== 0o600
          ) {
            return yield* new DeploymentError({
              reason: "Deployment adoption requires private file modes",
            });
          }

          return attrs;
        }),
        reconcile: Effect.fn("Celld.Deployment.reconcile")(function* reconcile({
          news,
          olds,
          output,
        }) {
          yield* validate(news);
          const directory = yield* shell.stat(news.directory);

          if (
            olds === undefined &&
            output?.sha256 === fingerprint(news) &&
            (yield* installed(news)) &&
            (yield* serving(news))
          ) {
            return output;
          }

          if (
            output === undefined &&
            directory !== undefined &&
            !(yield* installed(news))
          ) {
            return yield* new DeploymentError({
              reason:
                "Existing deployment directory requires explicit adoption",
            });
          }

          if (directory === undefined) {
            yield* shell.mkdir({ mode: 0o700, path: news.directory });
          } else if (
            directory.kind !== "directory" ||
            directory.mode !== 0o700
          ) {
            return yield* new DeploymentError({
              reason: "Deployment directory must have mode 700",
            });
          }

          if (!(yield* installed(news))) {
            yield* shell.write({
              bytes: new TextEncoder().encode(news.bundle),
              mode: 0o600,
              path: `${news.directory}/worker.mjs`,
            });
            yield* shell.write({
              bytes: new TextEncoder().encode(news.configuration),
              mode: 0o600,
              path: `${news.directory}/${news.bindingsFile === undefined ? "wrangler.json" : "wrangler.public.json"}`,
            });
          }

          if (news.bindingsFile !== undefined) {
            yield* must(shell, [
              "python3",
              "-c",
              bindingConfigurationScriptFor(news.secretNames),
              news.directory,
              news.bindingsFile,
            ]);
          }

          const publishedPointer = yield* must(shell, [
            "sh",
            "-c",
            `set -a; . ${shellQuote(news.environmentFile)}; set +a; exec ${shellQuote(news.binary)} deploy ${shellQuote(news.directory)} --json`,
          ]);

          const receipt = yield* Schema.decodeEffect(deployReceipt)(
            publishedPointer
          ).pipe(
            Effect.mapError(
              () =>
                new DeploymentError({ reason: "Invalid celld deploy receipt" })
            )
          );

          yield* waitForAdoption(news, receipt);

          return { ...news, sha256: fingerprint(news) };
        }),
      });
    })
  );
