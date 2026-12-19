#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AgentName } from "@rat-king/ratking-client/name";
import { ThreadId } from "@rat-king/ratking-client/t3-enrollment";
import { Console, Effect, Layer, References, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { probeUnavailable, requestProbe } from "../src/t3-probe.ts";
import { dryRun, reconcile, relay, view } from "../src/t3-relay.ts";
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

const viewCommand = Command.make(
  "view",
  { thread: Argument.String("thread") },
  ({ thread }) => view(thread)
);

const probeCommand = Command.make(
  "probe",
  {
    name: Argument.String("name"),
    socket: Flag.String("socket"),
    thread: Argument.String("thread"),
  },
  ({ name, socket, thread }) =>
    Effect.gen(function* probe() {
      const seat = { name, thread };

      const result =
        Schema.is(AgentName)(name) && Schema.is(ThreadId)(thread)
          ? yield* requestProbe(socket, seat)
          : probeUnavailable(seat, "Invalid probe seat name or thread ID");

      yield* Console.log(JSON.stringify(result));

      if (!result.ok) {
        process.exitCode = 1;
      }
    })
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
).pipe(Command.withSubcommands([reconcileCommand, probeCommand, viewCommand]));

NodeRuntime.runMain(
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    Effect.provideService(References.MinimumLogLevel, "Info")
  )
);
