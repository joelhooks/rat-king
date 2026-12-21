#!/usr/bin/env node
import { NodeRuntime, NodeServices, NodeStdio } from "@effect/platform-node";
import { Owner } from "@rat-king/work-domain";
import { Config, Effect, Layer, Logger, Schema } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { FetchHttpClient } from "effect/http";

import { workClientHttp } from "../src/work-api.ts";
import { workRegistration } from "../src/work-mcp.ts";

const workMcpLayer = Layer.unwrap(
  Effect.gen(function* configureWorkMcp() {
    const url = yield* Config.NonEmptyString("RATKING_WORK_URL");
    const token = yield* Config.Redacted("RATKING_WORK_BEARER");
    const rawOwner = yield* Config.NonEmptyString("RATKING_WORK_OWNER");
    const owner = yield* Schema.decodeEffect(Owner)(rawOwner);
    const client = yield* workClientHttp(url, token);

    return workRegistration({ client, owner });
  })
).pipe(
  Layer.provide(
    McpServer.layerStdio({
      name: "ratking-work-mcp",
      protocols: [
        McpProtocol.v2025_06_18,
        McpProtocol.v2025_03_26,
        McpProtocol.v2024_11_05,
      ],
      version: "0.1.0",
    })
  ),
  Layer.provide(NodeStdio.layer),
  Layer.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
  Layer.provide(Layer.succeed(Logger.LogToStderr, true))
);

NodeRuntime.runMain(Layer.launch(workMcpLayer));
