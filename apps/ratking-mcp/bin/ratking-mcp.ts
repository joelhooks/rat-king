#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { AgentName } from "@rat-king/ratking-client/name";
import { t3Thread } from "@rat-king/ratking-client/t3-signer";
import { Effect, Layer, Option, Schema } from "effect";

import { callLog } from "../src/hosted/log.ts";
import { clientLayer, server } from "../src/main.ts";

const args = process.argv.slice(2);

const [, name, flag, configPath] = args;

const stdioArgs = args.length === 2 && args[0] === "--as";

const httpArgs =
  args.length === 4 &&
  args[0] === "--as" &&
  flag === "--http" &&
  configPath !== undefined &&
  configPath.length > 0;

const startupFailure = (why: string, next: string) =>
  Effect.sync(() => {
    process.stderr.write(
      `${JSON.stringify({ failed: "Startup", next, why })}\n`
    );
  });

const run = Effect.gen(function* run() {
  const thread = yield* t3Thread;
  const t3Args = args.length === 1 && args[0] === "--t3";

  if (Option.isSome(thread) && t3Args) {
    return yield* Layer.launch(
      server({ cwd: process.cwd(), thread: thread.value })
    ).pipe(
      Effect.tapCause(() =>
        startupFailure(
          "Could not start T3 mail tools.",
          "Check RATKING_CONFIG and installed dependencies, then restart."
        )
      )
    );
  }

  if (
    Option.isSome(thread) ||
    (!stdioArgs && !httpArgs) ||
    !Schema.is(AgentName)(name)
  ) {
    process.stderr.write(
      `${JSON.stringify({ failed: "Usage", next: "Inside T3, use --t3 alone with T3CODE_THREAD_ID set. Outside T3, use --as <name> [--http <config>].", why: "A T3 thread can only sign as itself. Exactly one identity mode is required." })}\n`
    );
    process.exitCode = 2;

    return yield* Effect.void;
  }

  if (httpArgs) {
    const loading = import("../src/hosted/main.ts");

    const settle: (module: typeof loading) => typeof loading =
      Promise.resolve.bind(Promise);

    const { hosted } = yield* Effect.promise(settle.bind(undefined, loading));

    return yield* hosted(
      name,
      configPath,
      callLog((line) => {
        process.stderr.write(line);
      })
    ).pipe(
      Effect.provide(Layer.merge(clientLayer, NodeServices.layer)),
      Effect.tapCause(() =>
        startupFailure(
          "The hosted config, signing key, Rat King client or listener could not start. No identity was provisioned and no token was issued.",
          "Check the --http config, its signingKeySecret in the secret store, RATKING_CONFIG and the listen address, then restart."
        )
      )
    );
  }

  return yield* Layer.launch(server(name)).pipe(
    Effect.tapCause(() =>
      startupFailure(
        "The configured Rat King client or MCP server could not start. No identity was provisioned by this entrypoint.",
        "Check RATKING_CONFIG, the configured secret store, and installed dependencies, then restart the server."
      )
    )
  );
});

NodeRuntime.runMain(run, { disableErrorReporting: true });
