import { NodeServices, NodeStdio } from "@effect/platform-node";
import { Settings, settingsLayer } from "@rat-king/ratking-client/config";
import { directoryLayer } from "@rat-king/ratking-client/directory";
import { issuerLayer } from "@rat-king/ratking-client/issuer";
import { ratKingLayer } from "@rat-king/ratking-client/ratking";
import { secretStoreLayer } from "@rat-king/ratking-client/secrets";
import { Owner } from "@rat-king/work-domain";
import { workClientHttp } from "@rat-king/work-host/api";
import { workRegistration } from "@rat-king/work-host/mcp";
import {
  Config,
  Effect,
  Layer,
  Logger,
  Option,
  Predicate,
  Schema,
} from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { FetchHttpClient } from "effect/http";

import { mailInstructions, stdioRegistration } from "./tools.ts";
import type { ThreadSession } from "./tools.ts";

export { stdioRegistration as registration } from "./tools.ts";

export const clientLayer = ratKingLayer.pipe(
  Layer.provideMerge(issuerLayer),
  Layer.provideMerge(secretStoreLayer),
  Layer.provideMerge(directoryLayer),
  Layer.provideMerge(settingsLayer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, FetchHttpClient.layer))
);

const optionalWorkRegistration = (name: string) =>
  Layer.unwrap(
    Effect.gen(function* configureOptionalWork() {
      const url = yield* Config.option(
        Config.NonEmptyString("RATKING_WORK_URL")
      );

      const token = yield* Config.option(
        Config.Redacted("RATKING_WORK_BEARER")
      );

      if (Option.isNone(url) || Option.isNone(token)) {
        return Layer.empty;
      }

      const owner = yield* Schema.decodeEffect(Owner)(name);
      const client = yield* workClientHttp(url.value, token.value);

      return workRegistration({ client, owner });
    })
  ).pipe(Layer.provide(FetchHttpClient.layer));

export const mailProtocol = McpServer.layerStdio({
  instructions: mailInstructions,
  name: "ratking-mcp",
  protocols: [
    McpProtocol.v2025_06_18,
    McpProtocol.v2025_03_26,
    McpProtocol.v2024_11_05,
  ],
  version: "0.1.0",
});

const configuredServer = (session: string | ThreadSession) =>
  Layer.mergeAll(
    stdioRegistration(session),
    Predicate.isString(session)
      ? optionalWorkRegistration(session)
      : Layer.empty
  ).pipe(
    Layer.provide(clientLayer),
    Layer.provide(mailProtocol),
    Layer.provide(NodeStdio.layer),
    Layer.provide(Layer.succeed(Logger.LogToStderr, true))
  );

export const server = (name: string | ThreadSession) =>
  Layer.unwrap(Effect.as(Settings, configuredServer(name))).pipe(
    Layer.provide(settingsLayer),
    Layer.provide(NodeServices.layer)
  );
