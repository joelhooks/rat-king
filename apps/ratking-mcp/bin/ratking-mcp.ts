#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { AgentName } from "@rat-king/ratking-client/name";
import { Effect, Layer, Schema } from "effect";

import { callLog } from "../src/hosted/log.ts";
import { hosted } from "../src/hosted/main.ts";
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

if ((!stdioArgs && !httpArgs) || !Schema.is(AgentName)(name)) {
  process.stderr.write(
    `${JSON.stringify({ failed: "Usage", next: "node apps/ratking-mcp/bin/ratking-mcp.ts --as grokbot/<slug> [--http <hosted-config.json>]", why: "Exactly one valid --as name is required, optionally followed by --http and a config path." })}\n`
  );
  process.exitCode = 2;
} else if (httpArgs) {
  NodeRuntime.runMain(
    hosted(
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
    ),
    { disableErrorReporting: true }
  );
} else {
  NodeRuntime.runMain(
    Layer.launch(server(name)).pipe(
      Effect.tapCause(() =>
        startupFailure(
          "The configured Rat King client or MCP server could not start. No identity was provisioned by this entrypoint.",
          "Check RATKING_CONFIG, the configured secret store, and installed dependencies, then restart the server."
        )
      )
    ),
    { disableErrorReporting: true }
  );
}
