#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

import { fastSubcommand, runSingleCommand } from "../src/dispatch.ts";

const args = process.argv.slice(2);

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
} else if (subcommand === "delivery") {
  const { deliveryCommand } = await import("../src/delivery.ts");

  NodeRuntime.runMain(runSingleCommand(deliveryCommand, args));
} else if (subcommand === "standing") {
  const { standingCommand } = await import("../src/standing.ts");

  NodeRuntime.runMain(runSingleCommand(standingCommand, args));
} else if (subcommand === "whoami") {
  const { whoamiCommand } = await import("../src/identity.ts");

  NodeRuntime.runMain(runSingleCommand(whoamiCommand, args));
} else {
  const { doctorCommand } = await import("../src/identity.ts");

  NodeRuntime.runMain(runSingleCommand(doctorCommand, args));
}
