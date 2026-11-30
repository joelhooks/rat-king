/* oxlint-disable eslint/no-redeclare -- The hosted config Schema and its type share a name. */
import { Effect, FileSystem, Schema } from "effect";

const Port = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(65_535)
);

const Positive = Schema.Int.check(Schema.isGreaterThan(0));

export const PreregisteredClient = Schema.Struct({
  client_id: Schema.NonEmptyString,
  client_name: Schema.optionalKey(Schema.String),
  redirect_uris: Schema.NonEmptyArray(Schema.NonEmptyString),
});

export const HostedConfig = Schema.Struct({
  accessTokenSeconds: Schema.optionalKey(Positive),
  allowedHosts: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  allowedOrigins: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  consentAttemptsPerMinute: Schema.optionalKey(Positive),
  exposure: Schema.Literals(["tailnet", "public"]),
  inboxPollSeconds: Schema.optionalKey(Positive),
  listen: Schema.Struct({ host: Schema.NonEmptyString, port: Port }),
  maxBodyBytes: Schema.optionalKey(Positive),
  maxClients: Schema.optionalKey(Positive),
  preregisteredClients: Schema.optionalKey(Schema.Array(PreregisteredClient)),
  publicUrl: Schema.optionalKey(Schema.NonEmptyString),
  rateLimitPerMinute: Schema.optionalKey(Positive),
  redirectUriAllowlist: Schema.Array(Schema.NonEmptyString),
  refreshAbsoluteSeconds: Schema.optionalKey(Positive),
  refreshTokenSeconds: Schema.optionalKey(Positive),
  sessionIdleSeconds: Schema.optionalKey(Positive),
  sessionsPerGrant: Schema.optionalKey(Positive),
  signingKeySecret: Schema.NonEmptyString,
  stateDirectory: Schema.NonEmptyString,
  tailscale: Schema.optionalKey(Schema.NonEmptyString),
  tokenRequestsPer15Minutes: Schema.optionalKey(Positive),
});

export type HostedConfig = typeof HostedConfig.Type;

export interface Limits {
  readonly accessTokenSeconds: number;
  readonly consentAttemptsPerMinute: number;
  readonly inboxPollSeconds: number;
  readonly maxBodyBytes: number;
  readonly maxClients: number;
  readonly rateLimitPerMinute: number;
  readonly refreshTokenSeconds: number;
  readonly sessionIdleSeconds: number;
  readonly sessionsPerGrant: number;
  readonly tokenRequestsPer15Minutes: number;
}

export const limits = (config: HostedConfig): Limits => ({
  accessTokenSeconds: config.accessTokenSeconds ?? 600,
  consentAttemptsPerMinute: config.consentAttemptsPerMinute ?? 10,
  inboxPollSeconds: config.inboxPollSeconds ?? 5,
  maxBodyBytes: config.maxBodyBytes ?? 65_536,
  maxClients: config.maxClients ?? 200,
  rateLimitPerMinute: config.rateLimitPerMinute ?? 60,
  refreshTokenSeconds: config.refreshTokenSeconds ?? 30 * 24 * 3600,
  sessionIdleSeconds: config.sessionIdleSeconds ?? 1800,
  sessionsPerGrant: config.sessionsPerGrant ?? 8,
  tokenRequestsPer15Minutes: config.tokenRequestsPer15Minutes ?? 50,
});

export class HostedConfigError extends Schema.TaggedError<HostedConfigError>()(
  "HostedConfigError",
  { reason: Schema.String }
) {}

export const checkPublicUrl = (
  publicUrl: string
): Effect.Effect<URL, HostedConfigError> => {
  const url = URL.parse(publicUrl);

  return url !== null &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === ""
    ? Effect.succeed(url)
    : Effect.fail(
        new HostedConfigError({
          reason: "publicUrl must be an origin with no path, query or fragment",
        })
      );
};

export const readHostedConfig = Effect.fn("RatkingMcp.readHostedConfig")(
  function* readHostedConfig(path: string) {
    const fs = yield* FileSystem.FileSystem;

    const text = yield* fs
      .readFileString(path)
      .pipe(
        Effect.mapError(
          () =>
            new HostedConfigError({ reason: "Cannot read the hosted config" })
        )
      );

    const config = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(HostedConfig)
    )(text).pipe(
      Effect.mapError(
        (error) => new HostedConfigError({ reason: error.message })
      )
    );

    if (config.publicUrl !== undefined) {
      yield* checkPublicUrl(config.publicUrl);
    }

    return config;
  }
);
