import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Option, References } from "effect";
import { Command } from "effect/cli";

import { isUsageError, refuseUsage } from "../../mailbox/cli/usage.ts";
import { askStatusCommand } from "./ask-status.ts";
import { attentionCommand } from "./attention.ts";
import { deliveryCommand } from "./delivery.ts";
import { deskWakeCommand } from "./desk-wake.ts";
import { cliLogger, ROOT_DESCRIPTION } from "./dispatch.ts";
import { envelopeCommand } from "./envelope.ts";
import { filterCommand } from "./filter.ts";
import { healthCommand } from "./health.ts";
import { doctorCommand, whoamiCommand } from "./identity.ts";
import { inboxCommand, readCommand, threadCommand } from "./inbox.ts";
import {
  askCommand,
  dismissCommand,
  pendingCommand,
  replyCommand,
  sendCommand,
} from "./messaging.ts";
import { operatorCommands } from "./operator.ts";
import { refuse } from "./output.ts";
import { resolveCommand } from "./resolve-command.ts";
import { retiredImportCommand } from "./retired-import.ts";
import { roleCommand } from "./roles.ts";
import { seedNameStateCommand } from "./seed-name-state.ts";
import { sentCommand } from "./sent-command.ts";
import { snapshotCommand } from "./snapshot-command.ts";
import { standingCommand } from "./standing.ts";
import {
  operatorInThread,
  operatorRefusal,
  subcommandOf,
  t3Thread,
} from "./t3.ts";

export const command = Command.make("ratking").pipe(
  Command.withDescription(ROOT_DESCRIPTION),
  Command.withSubcommands([
    sendCommand,
    sentCommand,
    deliveryCommand,
    askCommand,
    askStatusCommand,
    replyCommand,
    inboxCommand,
    readCommand,
    threadCommand,
    pendingCommand,
    dismissCommand,
    whoamiCommand,
    doctorCommand,
    healthCommand,
    standingCommand,
    attentionCommand,
    filterCommand,
    ...operatorCommands,
    retiredImportCommand,
    snapshotCommand,
    seedNameStateCommand,
    resolveCommand,
    roleCommand,
    envelopeCommand,
    deskWakeCommand,
  ])
);

const runCommand = (args: readonly string[]) =>
  Command.runWith(command, { renderErrors: false, version: "0.1.0" })(
    args
  ).pipe(
    Effect.catchIf(isUsageError, refuseUsage(command, args)),
    Effect.provideService(References.MinimumLogLevel, "Warn"),
    Effect.provide(NodeCrypto.layer)
  );

export { cliLogger } from "./dispatch.ts";

export const runRatking = (args: readonly string[]) =>
  t3Thread.pipe(
    Effect.flatMap((thread) =>
      Option.isSome(thread) && operatorInThread(args)
        ? refuse(
            args.includes("--json"),
            subcommandOf(args) || "ratking",
            { as: "<name>" },
            operatorRefusal(thread.value)
          )
        : runCommand(args)
    ),
    Effect.provide(cliLogger)
  );

export const main = (args: readonly string[]) =>
  runRatking(args).pipe(Effect.provide(NodeServices.layer));
