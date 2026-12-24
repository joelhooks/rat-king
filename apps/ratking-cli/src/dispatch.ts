import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";

import { isUsageError, refuseUsage } from "../../mailbox/cli/usage.ts";

export const ROOT_DESCRIPTION =
  "Rat King client: signed mail between named agents. send, ask and reply sign with the name's key and never take its lease; inbox, read and thread peek and never ack; only inbox --hold consumes.";

export const cliLogger = Logger.layer([
  Logger.withConsoleError(Logger.formatLogFmt),
]);

export type FastSubcommand =
  | "ask"
  | "delivery"
  | "doctor"
  | "inbox"
  | "pending"
  | "read"
  | "reply"
  | "send"
  | "standing"
  | "thread"
  | "whoami";

const isFastSubcommand = (value: string): value is FastSubcommand =>
  value === "send" ||
  value === "ask" ||
  value === "reply" ||
  value === "pending" ||
  value === "inbox" ||
  value === "read" ||
  value === "thread" ||
  value === "delivery" ||
  value === "standing" ||
  value === "whoami" ||
  value === "doctor";

export const fastSubcommand = (
  args: readonly string[]
): FastSubcommand | undefined => {
  if (
    args.some(
      (arg) => arg === "--completions" || arg.startsWith("--completions=")
    )
  ) {
    return undefined;
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";

    if (arg === "--log-level") {
      index += 1;

      continue;
    }

    if (arg.startsWith("--log-level=")) {
      continue;
    }

    if (arg.startsWith("-")) {
      return undefined;
    }

    return isFastSubcommand(arg) ? arg : undefined;
  }

  return undefined;
};

export const runSingleCommand = <Name extends string, Input, Context, E, R>(
  subcommand: Command.Command<Name, Input, Context, E, R>,
  args: readonly string[]
) => {
  const root = Command.make("ratking").pipe(
    Command.withDescription(ROOT_DESCRIPTION),
    Command.withSubcommands([subcommand])
  );

  return Command.runWith(root, { renderErrors: false, version: "0.1.0" })(
    args
  ).pipe(
    Effect.catchIf(isUsageError, refuseUsage(root, args)),
    Effect.provideService(References.MinimumLogLevel, "Warn"),
    Effect.provide([NodeCrypto.layer, cliLogger, NodeServices.layer])
  );
};
