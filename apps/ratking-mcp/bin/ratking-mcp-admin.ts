#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { AgentName } from "@rat-king/ratking-client/name";
import { Effect, Option, Schema } from "effect";

import {
  consentCode,
  listClients,
  listGrants,
  probeGrant,
  requireServiceUser,
  revoke,
} from "../src/hosted/admin.ts";
import type { HostedConfig } from "../src/hosted/config.ts";
import { readHostedConfig } from "../src/hosted/config.ts";

const USAGE = [
  "ratking-mcp-admin consent --config <hosted.json> --as <name> --client <client-id> --out <new-file> [--minutes 1-60]",
  "ratking-mcp-admin clients --config <hosted.json>",
  "ratking-mcp-admin probe-grant --config <hosted.json> --as <name> --out <new-file> [--days 1-3650]",
  "ratking-mcp-admin grants --config <hosted.json>",
  "ratking-mcp-admin revoke --config <hosted.json> (--grant <id> | --client <id> | --all)",
  "Run every command as the service user, e.g. sudo -u ratking-mcp.",
].join("\n");

const VALUED = new Set([
  "as",
  "client",
  "config",
  "days",
  "grant",
  "minutes",
  "out",
]);

const parse = (argv: readonly string[]) => {
  const flags = new Map<string, string>();

  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index] ?? "";

    const name = key.startsWith("--") ? key.slice(2) : "";

    const value = argv[index + 1];

    if (name === "all" && !flags.has("all")) {
      flags.set("all", "true");
    } else if (
      VALUED.has(name) &&
      !flags.has(name) &&
      value !== undefined &&
      !value.startsWith("--")
    ) {
      flags.set(name, value);

      index += 1;
    } else {
      return Option.none<Map<string, string>>();
    }
  }

  return Option.some(flags);
};

const [command = "", ...rest] = process.argv.slice(2);

const parsed = parse(rest);

const flags = Option.getOrElse(parsed, () => new Map<string, string>());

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

const bounded = (name: string, fallback: number, maximum: number) => {
  const raw = flags.get(name);

  if (raw === undefined) {
    return Option.some(fallback);
  }

  const value = /^[1-9][0-9]{0,4}$/u.test(raw) ? Number(raw) : 0;

  return value >= 1 && value <= maximum ? Option.some(value) : Option.none();
};

const identity = Option.filter(
  Option.fromNullishOr(flags.get("as")),
  Schema.is(AgentName)
);

const consent = (config: HostedConfig) => {
  const minutes = bounded("minutes", 10, 60);

  const clientId = flags.get("client");

  const codeFile = flags.get("out");

  if (Option.isNone(identity)) {
    return usage("consent needs a valid --as name");
  }

  if (Option.isNone(minutes)) {
    return usage("--minutes must be a whole number from 1 to 60");
  }

  if (clientId === undefined || codeFile === undefined) {
    return usage(
      "consent needs --client <client-id> (see the clients command) and --out <new-file>; the code is written there with mode 0600, never printed"
    );
  }

  return consentCode(config, {
    clientId,
    codeFile,
    identity: identity.value,
    minutes: minutes.value,
  }).pipe(
    Effect.flatMap((written) =>
      print({
        clientId,
        codeFile: written.codeFile,
        expiresInMinutes: minutes.value,
        identity: identity.value,
        next: "Send the file's code to the resource owner over Rat King with encrypt: true, naming the client id, then delete the file. It works once, for that client only.",
      })
    )
  );
};

const clients = (config: HostedConfig) =>
  listClients(config).pipe(
    Effect.flatMap((listed) => print({ clients: listed }))
  );

const grants = (config: HostedConfig) =>
  listGrants(config).pipe(
    Effect.flatMap((listed) => print({ grants: listed }))
  );

const probe = (config: HostedConfig) => {
  const days = bounded("days", 365, 3650);

  const out = flags.get("out");

  if (Option.isNone(identity)) {
    return usage("probe-grant needs a valid --as name");
  }

  if (Option.isNone(days)) {
    return usage("--days must be a whole number from 1 to 3650");
  }

  if (out === undefined) {
    return usage(
      "probe-grant needs --out <new-file>; the token is written there with mode 0600, never printed"
    );
  }

  return probeGrant(config, identity.value, days.value, out).pipe(
    Effect.flatMap((issued) =>
      print({
        grantId: issued.grantId,
        next: "Move the token file's contents into the secret store for the probe, then delete the file.",
        tokenFile: issued.tokenFile,
      })
    )
  );
};

const revokeGrants = (config: HostedConfig) => {
  const grant = flags.get("grant");

  const client = flags.get("client");

  const chosen = [
    flags.has("all"),
    grant !== undefined,
    client !== undefined,
  ].filter(Boolean).length;

  if (chosen !== 1) {
    return usage("revoke needs exactly one of --grant, --client or --all");
  }

  if (grant !== undefined) {
    return revoke(config, { grant }).pipe(Effect.flatMap(print));
  }

  return client === undefined
    ? revoke(config, { all: true }).pipe(Effect.flatMap(print))
    : revoke(config, { client }).pipe(Effect.flatMap(print));
};

const commands = new Map([
  ["clients", clients],
  ["consent", consent],
  ["grants", grants],
  ["probe-grant", probe],
  ["revoke", revokeGrants],
]);

const configPath = flags.get("config");

const chosen = commands.get(command);

if (Option.isNone(parsed)) {
  NodeRuntime.runMain(usage("Unknown, repeated or valueless flag"));
} else if (chosen === undefined) {
  NodeRuntime.runMain(usage("Unknown command"));
} else if (configPath === undefined) {
  NodeRuntime.runMain(usage("--config is required"));
} else {
  NodeRuntime.runMain(
    readHostedConfig(configPath).pipe(
      Effect.tap((config) => requireServiceUser(config, process.getuid?.())),
      Effect.flatMap(chosen),
      Effect.match({
        onFailure: (failure) => {
          process.stderr.write(
            `${JSON.stringify({ failed: failure._tag, next: "Check the hosted config, and run as the service user that owns the state directory.", why: failure.reason })}\n`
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
