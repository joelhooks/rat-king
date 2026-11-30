#!/usr/bin/env node
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer, References } from "effect";

import { relay } from "../src/t3-relay.ts";

NodeRuntime.runMain(
  relay.pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    Effect.provideService(References.MinimumLogLevel, "Warn")
  )
);
