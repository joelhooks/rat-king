import {
  NodeCrypto,
  NodeHttpClient,
  NodeRuntime,
  NodeServices,
} from "@effect/platform-node";
import {
  ConfigProvider,
  Console,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Ref,
  References,
  Schema,
  Stream,
} from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { settingsLayer } from "../../packages/ratking-client/src/config.ts";
import { directoryLayer } from "../../packages/ratking-client/src/directory.ts";
import { issuerLayer } from "../../packages/ratking-client/src/issuer.ts";
import {
  RatKing,
  ReaderState,
  ratKingLayer,
} from "../../packages/ratking-client/src/ratking.ts";
import { secretStoreLayer } from "../../packages/ratking-client/src/secrets.ts";
import { generate, readInputs } from "./identities.ts";
import { serveLocal } from "./local.ts";

class BenchmarkError extends Schema.TaggedError<BenchmarkError>()(
  "BenchmarkError",
  {
    reason: Schema.String,
  }
) {}

interface PendingWake {
  readonly acked: Deferred.Deferred<boolean, BenchmarkError>;
  readonly tag: string;
  readonly woke: Deferred.Deferred<number, BenchmarkError>;
}

interface PairedSample {
  readonly cliExitMs: number;
  readonly run: number;
  readonly sendToWakeMs: number;
  readonly wakeMinusCliMs: number;
}

const WAIT_TIMEOUT = "30 seconds";

const awaitBounded = <A>(
  deferred: Deferred.Deferred<A, BenchmarkError>,
  label: string
) =>
  Deferred.await(deferred).pipe(
    Effect.timeoutOrElse({
      duration: WAIT_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new BenchmarkError({
            reason: `Timed out waiting for ${label} after ${WAIT_TIMEOUT}`,
          })
        ),
    })
  );

const percentile = (sorted: readonly number[], fraction: number) =>
  sorted[
    Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil(sorted.length * fraction) - 1)
    )
  ] ?? 0;

const round = (value: number) => Math.round(value * 10) / 10;

const summarize = (values: readonly number[]) => {
  const sorted = [...values].toSorted((left, right) => left - right);

  return {
    maxMs: round(sorted.at(-1) ?? 0),
    minMs: round(sorted[0] ?? 0),
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    runs: sorted.length,
  };
};

const scratchBase = Effect.fn("Bench.scratchBase")(function* scratchBase() {
  const fs = yield* FileSystem.FileSystem;

  const path = yield* Path.Path;

  const configured = process.env.TMPDIR;

  const base =
    configured !== undefined &&
    configured !== "" &&
    !configured.startsWith("/tmp")
      ? configured
      : path.join(process.env.HOME ?? ".", ".cache", "rkt");

  yield* fs.makeDirectory(base, { mode: 0o700, recursive: true });

  return base;
});

const runSendCli = Effect.fn("Bench.runSendCli")(
  function* runSendCli(
    cliPath: string,
    repoRoot: string,
    env: Readonly<Record<string, string>>,
    body: string
  ) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [
          cliPath,
          "send",
          "--as",
          "reader-1",
          "--to",
          "reader-0",
          "--body",
          body,
          "--json",
        ],
        {
          cwd: repoRoot,
          env,
          extendEnv: false,
          stdin: "ignore",
        }
      )
    );

    const output = yield* Effect.all(
      {
        status: child.exitCode,
        stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      },
      { concurrency: "unbounded" }
    );

    const finishedAt = performance.now();

    const status = Number(output.status);

    if (status !== 0) {
      const detail = output.stderr === "" ? output.stdout : output.stderr;

      return yield* new BenchmarkError({
        reason: `ratking send exited with ${status}: ${detail}`,
      });
    }

    return finishedAt;
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: WAIT_TIMEOUT,
    orElse: () =>
      Effect.fail(
        new BenchmarkError({
          reason: `Timed out waiting for ratking send subprocess after ${WAIT_TIMEOUT}`,
        })
      ),
  })
);

const runBenchmark = Effect.fn("Bench.sendToWake")(function* runBenchmark(
  runs: number,
  warmup: number
) {
  const fs = yield* FileSystem.FileSystem;

  const path = yield* Path.Path;

  const repoRoot = path.resolve(import.meta.dirname, "../..");

  const cliPath = path.join(
    repoRoot,
    "apps",
    "ratking-cli",
    "bin",
    "ratking.ts"
  );

  const base = yield* scratchBase();

  const workspace = yield* fs.makeTempDirectoryScoped({
    directory: base,
    prefix: "bench-send-to-wake-",
  });

  const inputsDir = path.join(workspace, "inputs");

  yield* generate(inputsDir, 4);

  const documentsPath = path.join(inputsDir, "documents.json");

  const { inputs, documents } = yield* readInputs(inputsDir, documentsPath);

  const docsText = yield* fs.readFileString(documentsPath);

  const origin = yield* serveLocal(inputs, docsText, "names");

  const [firstReader] = inputs.readers;

  if (firstReader === undefined) {
    return yield* new BenchmarkError({
      reason: "Expected at least one reader identity",
    });
  }

  const didTemplate = firstReader.did.replace("reader-0", "{agent}");

  const credsDir = path.join(workspace, "creds");

  const senderStateDir = path.join(workspace, "sender-state");

  const readerStateDir = path.join(workspace, "reader-state");

  yield* fs.makeDirectory(credsDir, { mode: 0o700, recursive: true });

  yield* fs.makeDirectory(senderStateDir, { mode: 0o700, recursive: true });

  yield* fs.makeDirectory(readerStateDir, { mode: 0o700, recursive: true });

  const entries: Record<
    string,
    { readonly did: string; readonly document: (typeof documents)[number] }
  > = {};

  for (const [index, identity] of inputs.readers.entries()) {
    const name = `reader-${index}`;

    const secretPath = path.join(
      credsDir,
      `rat_king_fleet_agent_${name}_identity`
    );

    yield* fs.writeFileString(secretPath, JSON.stringify(identity), {
      mode: 0o600,
    });

    const doc = documents.find((candidate) => candidate.id === identity.did);

    if (doc === undefined) {
      return yield* new BenchmarkError({
        reason: `Missing document for ${name}`,
      });
    }

    entries[name] = { did: identity.did, document: doc };
  }

  const directoryPath = path.join(senderStateDir, "directory.json");

  yield* fs.writeFileString(directoryPath, JSON.stringify(entries), {
    mode: 0o600,
  });

  const cliConfigPath = path.join(workspace, "cli-config.json");

  yield* fs.writeFileString(
    cliConfigPath,
    JSON.stringify({
      didTemplate,
      directory: directoryPath,
      documents: [documentsPath],
      encrypt: true,
      endpoint: origin,
      serviceDid: inputs.service.did,
      state: senderStateDir,
    }),
    { mode: 0o600 }
  );

  const readerConfigPath = path.join(workspace, "reader-config.json");

  yield* fs.writeFileString(
    readerConfigPath,
    JSON.stringify({
      didTemplate,
      directory: directoryPath,
      documents: [documentsPath],
      encrypt: true,
      endpoint: origin,
      serviceDid: inputs.service.did,
      state: readerStateDir,
    }),
    { mode: 0o600 }
  );

  const compileCache = process.env.NODE_COMPILE_CACHE;

  const baseEnv = {
    CREDENTIALS_DIRECTORY: credsDir,
    HOME: process.env.HOME ?? "",
    PATH: process.env.PATH ?? "",
    RATKING_CONFIG: cliConfigPath,
    RAT_KING_SECRET_SOURCE: "systemd",
    TMPDIR: base,
  };

  const cliEnv =
    compileCache !== undefined && compileCache !== ""
      ? { ...baseEnv, NODE_COMPILE_CACHE: compileCache }
      : baseEnv;

  const readerConfig = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      CREDENTIALS_DIRECTORY: credsDir,
      RATKING_CONFIG: readerConfigPath,
      RAT_KING_SECRET_SOURCE: "systemd",
    })
  );

  const readerLayer = ratKingLayer.pipe(
    Layer.provideMerge(issuerLayer),
    Layer.provideMerge(secretStoreLayer),
    Layer.provideMerge(directoryLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(readerConfig),
    Layer.provideMerge(Layer.merge(NodeServices.layer, FetchHttpClient.layer))
  );

  const pendingRef = yield* Ref.make(Option.none<PendingWake>());

  const liveReady = yield* Deferred.make<boolean, BenchmarkError>();

  const drainedReady = yield* Deferred.make<boolean, BenchmarkError>();

  return yield* Effect.gen(function* measure() {
    const ratking = yield* RatKing;

    yield* ratking.run(
      {
        alive: () => false,
        env: Option.some("reader-0"),
        onState: (reader) => {
          if (ReaderState.$is("Live")(reader)) {
            Deferred.doneUnsafe(liveReady, Effect.succeed(true));
          }

          if (ReaderState.$is("Refused")(reader)) {
            Deferred.doneUnsafe(
              liveReady,
              Effect.fail(
                new BenchmarkError({
                  reason: `Reader refused: ${reader.reason}`,
                })
              )
            );
          }
        },
        pane: Option.none(),
        pid: process.pid,
        session: "bench-reader-0",
      },
      (inbound, _settled, ack) =>
        Effect.gen(function* surface() {
          const wokeAt = performance.now();

          const pending = yield* Ref.get(pendingRef);

          const matched =
            !("record" in inbound) &&
            Option.isSome(pending) &&
            inbound.body.includes(pending.value.tag);

          if (matched && Option.isSome(pending)) {
            yield* Deferred.succeed(pending.value.woke, wokeAt);
          }

          if (ack === undefined) {
            if (matched && Option.isSome(pending)) {
              yield* Deferred.fail(
                pending.value.acked,
                new BenchmarkError({
                  reason: `Reader did not provide an ack handle for ${pending.value.tag}`,
                })
              );
            }

            return;
          }

          const settle = ack.pipe(
            Effect.matchEffect({
              onFailure: (error) =>
                matched && Option.isSome(pending)
                  ? Deferred.fail(
                      pending.value.acked,
                      new BenchmarkError({
                        reason: `Ack failed for ${pending.value.tag}: ${String(error)}`,
                      })
                    )
                  : Effect.void,
              onSuccess: () =>
                matched && Option.isSome(pending)
                  ? Deferred.succeed(pending.value.acked, true)
                  : Effect.void,
            })
          );

          yield* Effect.forkDetach(settle);
        }),
      (drained) => {
        if (drained) {
          Deferred.doneUnsafe(drainedReady, Effect.succeed(true));
        }
      }
    );

    yield* awaitBounded(liveReady, "reader live");

    yield* awaitBounded(drainedReady, "initial drain");

    const wakeSamples: number[] = [];

    const cliExitSamples: number[] = [];

    const samples: PairedSample[] = [];

    const total = warmup + runs;

    for (let index = 0; index < total; index += 1) {
      const tag = `bench-send-to-wake-${index + 1}`;

      const woke = yield* Deferred.make<number, BenchmarkError>();

      const acked = yield* Deferred.make<boolean, BenchmarkError>();

      yield* Ref.set(pendingRef, Option.some({ acked, tag, woke }));

      const startedAt = performance.now();

      const finishedAt = yield* runSendCli(cliPath, repoRoot, cliEnv, tag);

      const wokeAt = yield* awaitBounded(woke, `wake for ${tag}`);

      yield* awaitBounded(acked, `ack for ${tag}`);

      yield* Ref.set(pendingRef, Option.none());

      if (index >= warmup) {
        const sendToWakeMs = wokeAt - startedAt;

        const cliExitMs = finishedAt - startedAt;

        wakeSamples.push(sendToWakeMs);

        cliExitSamples.push(cliExitMs);

        samples.push({
          cliExitMs: round(cliExitMs),
          run: index - warmup + 1,
          sendToWakeMs: round(sendToWakeMs),
          wakeMinusCliMs: round(sendToWakeMs - cliExitMs),
        });
      }
    }

    const slowestThree = [...samples]
      .toSorted((left, right) => right.sendToWakeMs - left.sendToWakeMs)
      .slice(0, 3);

    const report = {
      cliExit: summarize(cliExitSamples),
      path: "send-to-wake",
      samples,
      sendToWake: summarize(wakeSamples),
      slowestThree,
      warmup,
    };

    return yield* Console.log(JSON.stringify(report, null, 2));
  }).pipe(Effect.provide(readerLayer));
});

const command = Command.make(
  "bench-send-to-wake",
  {
    runs: Flag.Int("runs").pipe(Flag.withDefault(25)),
    warmup: Flag.Int("warmup").pipe(Flag.withDefault(2)),
  },
  ({ runs, warmup }) =>
    runBenchmark(runs, warmup).pipe(
      Effect.scoped,
      Effect.provideService(References.MinimumLogLevel, "Error"),
      Effect.provide(Logger.layer([]))
    )
);

NodeRuntime.runMain(
  Command.runWith(command, { version: "0.1.0" })(process.argv.slice(2)).pipe(
    Effect.provide([
      NodeHttpClient.layerUndici,
      NodeServices.layer,
      NodeCrypto.layer,
    ])
  )
);
