#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

import type { FastSendRuntime, RawFastSendArgs } from "../src/send-fast.ts";

const BOOL_FLAGS = new Set([
  "--allow-secret",
  "--cc-on-purpose",
  "--encrypt",
  "--json",
  "--quiet",
]);

const VALUE_FLAGS = new Set(["--as", "--body", "--cc", "--summary", "--to"]);

const readFlagValue = (
  args: readonly string[],
  index: number,
  allowDash: boolean
) => {
  const next = args[index + 1];

  if (next === undefined) {
    return null;
  }

  if (next.startsWith("-") && !(allowDash && next === "-")) {
    return null;
  }

  return next;
};

const parseFastSendArgs = (args: readonly string[]): RawFastSendArgs | null => {
  if (args[0] !== "send" || process.env.T3CODE_THREAD_ID !== undefined) {
    return null;
  }

  const bools = new Set<string>();

  const values = new Map<string, string>();

  const cc: string[] = [];

  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";

    if (BOOL_FLAGS.has(arg)) {
      bools.add(arg);

      continue;
    }

    const eq = arg.indexOf("=");

    const flag = eq === -1 ? arg : arg.slice(0, eq);

    if (!VALUE_FLAGS.has(flag)) {
      return null;
    }

    const value =
      eq === -1
        ? readFlagValue(args, index, flag === "--body")
        : arg.slice(eq + 1);

    if (value === null) {
      return null;
    }

    if (eq === -1) {
      index += 1;
    }

    if (flag === "--cc") {
      cc.push(value);
    } else if (values.has(flag)) {
      return null;
    } else {
      values.set(flag, value);
    }
  }

  const to = values.get("--to");

  const body = values.get("--body");

  if (to === undefined || body === undefined) {
    return null;
  }

  return {
    allowSecret: bools.has("--allow-secret"),
    as: values.get("--as"),
    body,
    cc,
    ccOnPurpose: bools.has("--cc-on-purpose"),
    encrypt: bools.has("--encrypt"),
    json: bools.has("--json"),
    quiet: bools.has("--quiet"),
    summary: values.get("--summary"),
    to,
  };
};

const args = process.argv.slice(2);

const fastSend = parseFastSendArgs(args);

if (fastSend === null) {
  const { fastSubcommand, runSingleCommand } =
    await import("../src/dispatch.ts");

  const subcommand = fastSubcommand(args);

  if (subcommand === undefined) {
    const { main } = await import("../src/main.ts");

    NodeRuntime.runMain(main(args));
  } else if (subcommand === "send") {
    const { sendCommand } = await import("../src/messaging.ts");

    NodeRuntime.runMain(runSingleCommand(sendCommand, args));
  } else if (subcommand === "ask") {
    const { askCommand } = await import("../src/messaging.ts");

    NodeRuntime.runMain(runSingleCommand(askCommand, args));
  } else if (subcommand === "reply") {
    const { replyCommand } = await import("../src/messaging.ts");

    NodeRuntime.runMain(runSingleCommand(replyCommand, args));
  } else if (subcommand === "pending") {
    const { pendingCommand } = await import("../src/messaging.ts");

    NodeRuntime.runMain(runSingleCommand(pendingCommand, args));
  } else if (subcommand === "inbox") {
    const { inboxCommand } = await import("../src/inbox.ts");

    NodeRuntime.runMain(runSingleCommand(inboxCommand, args));
  } else if (subcommand === "read") {
    const { readCommand } = await import("../src/inbox.ts");

    NodeRuntime.runMain(runSingleCommand(readCommand, args));
  } else if (subcommand === "thread") {
    const { threadCommand } = await import("../src/inbox.ts");

    NodeRuntime.runMain(runSingleCommand(threadCommand, args));
  } else if (subcommand === "whoami") {
    const { whoamiCommand } = await import("../src/identity.ts");

    NodeRuntime.runMain(runSingleCommand(whoamiCommand, args));
  } else {
    const { doctorCommand } = await import("../src/identity.ts");

    NodeRuntime.runMain(runSingleCommand(doctorCommand, args));
  }
} else {
  const { runFastSend } = await import("../src/send-fast.ts");

  const runtime: FastSendRuntime = {};

  if (process.env.RAT_KING_SECRET_SOURCE !== "systemd") {
    const { layer: spawnerLayer } =
      await import("@effect/platform-node/NodeChildProcessSpawner");

    Object.assign(runtime, { spawnerLayer });
  }

  if (fastSend.body === "-") {
    const { layer: stdioLayer } =
      await import("@effect/platform-node/NodeStdio");

    Object.assign(runtime, { stdioLayer });
  }

  NodeRuntime.runMain(runFastSend(fastSend, runtime));
}
