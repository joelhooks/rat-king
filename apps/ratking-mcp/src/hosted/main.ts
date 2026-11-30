import { SecretStore } from "@rat-king/ratking-client/secrets";
import { Effect, Redacted, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";

import { registration } from "../tools.ts";
import { startHosted } from "./app.ts";
import type { HostedConfig } from "./config.ts";
import { readHostedConfig } from "./config.ts";
import type { CallLog } from "./log.ts";

export class SigningKeyError extends Schema.TaggedError<SigningKeyError>()(
  "SigningKeyError",
  { reason: Schema.String }
) {}

export const signingKeyFrom = Effect.fn("RatkingMcp.signingKeyFrom")(
  function* signingKeyFrom(secretName: string) {
    const store = yield* SecretStore;

    const leased = yield* store.lease(secretName).pipe(
      Effect.mapError(
        () =>
          new SigningKeyError({
            reason: "The secret store refused the signing key lease",
          })
      )
    );

    const value = Redacted.value(leased).trim();

    if (value.length < 32) {
      return yield* new SigningKeyError({
        reason: "The signing key must be at least 32 characters",
      });
    }

    return Redacted.make(value);
  }
);

export const serveHosted = Effect.fn("RatkingMcp.serveHosted")(
  function* serveHosted(input: {
    readonly config: HostedConfig;
    readonly identity: string;
    readonly log: CallLog;
    readonly signingKey: Redacted.Redacted;
  }) {
    const client = yield* McpTest.makeClient(registration(input.identity), {
      name: "ratking-mcp",
      protocols: [McpProtocol.v2025_06_18],
      version: "0.1.0",
    });

    return yield* startHosted({ ...input, client });
  }
);

export const hosted = (identity: string, configPath: string, log: CallLog) =>
  Effect.gen(function* serveConfigured() {
    const config = yield* readHostedConfig(configPath);

    const signingKey = yield* signingKeyFrom(config.signingKeySecret);

    yield* serveHosted({ config, identity, log, signingKey });

    return yield* Effect.never;
  }).pipe(Effect.scoped);
