#!/usr/bin/env node
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer, References } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { dryRun, reconcile, relay } from "../src/t3-relay.ts";
import { RelayFault } from "../src/t3-wake.ts";

const reconcileCommand = Command.make(
  "reconcile",
  {
    notAccepted: Flag.Boolean("not-accepted").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Clear only after independently confirming T3 did not accept the turn"
      )
    ),
    thread: Argument.String("thread"),
  },
  ({ thread, notAccepted }) => reconcile(thread, notAccepted)
);

const command = Command.make(
  "ratking-t3-relay",
  {
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Check config, local T3 status and signing key without sending or taking a lease"
      )
    ),
    once: Flag.Boolean("once").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run the diagnostic exactly once, with --dry-run")
    ),
  },
  ({ dryRun: diagnostics, once }) => {
    if (diagnostics && once) {
      return dryRun;
    }

    return diagnostics || once
      ? Effect.fail(
          new RelayFault({ reason: "Use --once and --dry-run together" })
        )
      : relay;
  }
).pipe(Command.withSubcommands([reconcileCommand]));

NodeRuntime.runMain(
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    Effect.provideService(References.MinimumLogLevel, "Info")
  )
);
