#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { AgentName } from "@rat-king/ratking-client/name";
import { Effect, Schema } from "effect";

import {
  consentCode,
  listGrants,
  probeGrant,
  revoke,
} from "../src/hosted/admin.ts";
import type { HostedConfig } from "../src/hosted/config.ts";
import { readHostedConfig } from "../src/hosted/config.ts";

const USAGE = [
  "ratking-mcp-admin consent --config <hosted.json> --as <name> [--minutes 10]",
  "ratking-mcp-admin probe-grant --config <hosted.json> --as <name> [--days 365]",
  "ratking-mcp-admin grants --config <hosted.json>",
  "ratking-mcp-admin revoke --config <hosted.json> (--grant <id> | --client <id> | --all)",
].join("\n");

const [command = "", ...rest] = process.argv.slice(2);

const flags = new Map<string, string>();

for (let index = 0; index < rest.length; index += 1) {
  const key = rest[index] ?? "";

  const value = rest[index + 1];

  if (key === "--all") {
    flags.set("all", "true");
  } else if (key.startsWith("--") && value !== undefined) {
    flags.set(key.slice(2), value);

    index += 1;
  }
}

const print = (value: Schema.Json) =>
  Effect.sync(() => {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  });

const usage = (why: string) =>
  Effect.sync(() => {
    process.stderr.write(
      `${JSON.stringify({ failed: "Usage", next: USAGE, why })}\n`
    );

    process.exitCode = 2;
  });

const identity = flags.get("as");

const named = identity !== undefined && Schema.is(AgentName)(identity);

const consent = (config: HostedConfig) => {
  const minutes = Number(flags.get("minutes") ?? "10");

  return named && identity !== undefined
    ? consentCode(config, identity, minutes).pipe(
        Effect.flatMap((code) =>
          print({
            code,
            expiresInMinutes: minutes,
            identity,
            next: "Send the code to the resource owner over Rat King with encrypt: true. It works once.",
          })
        )
      )
    : usage("consent needs a valid --as name");
};

const grants = (config: HostedConfig) =>
  listGrants(config).pipe(
    Effect.flatMap((listed) => print({ grants: listed }))
  );

const probe = (config: HostedConfig) =>
  named && identity !== undefined
    ? probeGrant(config, identity, Number(flags.get("days") ?? "365")).pipe(
        Effect.flatMap((issued) =>
          print({
            grantId: issued.grantId,
            next: "Store refreshToken in the secret store for the probe; it is shown once.",
            refreshToken: issued.refreshToken,
          })
        )
      )
    : usage("probe-grant needs a valid --as name");

const revokeGrants = (config: HostedConfig) => {
  const grant = flags.get("grant");

  const client = flags.get("client");

  if (flags.has("all")) {
    return revoke(config, { all: true }).pipe(Effect.flatMap(print));
  }

  if (grant !== undefined) {
    return revoke(config, { grant }).pipe(Effect.flatMap(print));
  }

  return client === undefined
    ? usage("revoke needs --grant, --client or --all")
    : revoke(config, { client }).pipe(Effect.flatMap(print));
};

const commands = new Map([
  ["consent", consent],
  ["grants", grants],
  ["probe-grant", probe],
  ["revoke", revokeGrants],
]);

const run = (config: HostedConfig) => {
  const chosen = commands.get(command);

  return chosen === undefined ? usage("Unknown command") : chosen(config);
};

const configPath = flags.get("config");

if (configPath === undefined) {
  NodeRuntime.runMain(usage("--config is required"));
} else {
  NodeRuntime.runMain(
    readHostedConfig(configPath).pipe(
      Effect.flatMap(run),
      Effect.match({
        onFailure: (failure) => {
          process.stderr.write(
            `${JSON.stringify({ failed: failure._tag, next: "Check the hosted config and the state directory's owner and mode.", why: failure.reason })}\n`
          );

          process.exitCode = 1;
        },
        onSuccess: () => {
          process.exitCode ??= 0;
        },
      }),
      Effect.provide(NodeServices.layer)
    ),
    { disableErrorReporting: true }
  );
}
