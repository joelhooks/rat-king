/* oxlint-disable eslint/max-classes-per-file -- Effect service and Schema contracts share their owning port. */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { AgentName, Did, Reserved } from "./name.ts";
import type { ReservedValue } from "./name.ts";
import { secretSource } from "./systemd-credentials.ts";

export const ToolName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u)
);

export const CommandIssuer = Schema.Struct({
  command: Schema.NonEmptyArray(Schema.String),
});

export const ServiceIssuer = Schema.Struct({
  endpoint: Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/u)),
  host: Schema.String.check(
    Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u)
  ),
});

export const IssuerSetting = Schema.Union([CommandIssuer, ServiceIssuer]);

export type IssuerSettingValue = typeof IssuerSetting.Type;

export const RelaySetting = Schema.Struct({
  copyOutbound: Schema.optionalKey(Schema.Boolean),
  fallbackMinutes: Schema.Finite.check(Schema.isGreaterThan(0)),
  mode: Schema.Literals(["copy", "front"]),
  name: AgentName,
  to: AgentName,
});

export type RelaySettingValue = typeof RelaySetting.Type;

export const relaysOf = (
  relay: RelaySettingValue | readonly RelaySettingValue[] | undefined
): readonly RelaySettingValue[] => {
  if (relay === undefined) {
    return [];
  }

  return Schema.is(RelaySetting)(relay) ? [relay] : relay;
};

export const ThreadRouting = Schema.Struct({
  name: AgentName,
  owners: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        AgentName,
        Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*\/$/u)),
      ])
    )
  ),
  senders: Schema.optionalKey(Schema.Array(AgentName)),
  threads: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});

export type ThreadRoutingValue = typeof ThreadRouting.Type;

export const PiConfig = Schema.Struct({
  alarmCrashDid: Schema.optionalKey(Did),
  askTimeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
  ),
  attentionLevers: Schema.optionalKey(Schema.Boolean),
  ccDigestMinutes: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    )
  ),
  didTemplate: Schema.String.check(
    Schema.isPattern(/^did:web:[^#{}\s]*\{agent\}[^#{}\s]*$/u)
  ),
  directory: Schema.optionalKey(Schema.String),
  documents: Schema.optionalKey(Schema.Array(Schema.String)),
  encrypt: Schema.optionalKey(Schema.Boolean),
  endpoint: Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/u)),
  issuer: Schema.optionalKey(IssuerSetting),
  refuse: Schema.optionalKey(Schema.Array(AgentName)),
  relay: Schema.optionalKey(
    Schema.Union([RelaySetting, Schema.Array(RelaySetting)])
  ),
  reserved: Schema.optionalKey(Reserved),
  roleAllowlist: Schema.optionalKey(Schema.Array(AgentName)),
  secretsCommand: Schema.optionalKey(Schema.String),
  serviceDid: Did,
  signerNames: Schema.optionalKey(Schema.Array(AgentName)),
  state: Schema.optionalKey(Schema.String),
  threadRouting: Schema.optionalKey(Schema.Array(ThreadRouting)),
  toolName: Schema.optionalKey(ToolName),
  turnRecords: Schema.optionalKey(Schema.Boolean),
});

export type PiConfigValue = typeof PiConfig.Type;

export interface SettingsValue {
  readonly alarmCrashDid?: string;
  readonly attentionLevers?: boolean;
  readonly askTimeoutMs: number;
  readonly ccDigestMinutes?: Readonly<Record<string, number>>;
  readonly didTemplate: string;
  readonly directory: string;
  readonly documents: readonly string[];
  readonly encrypt: boolean;
  readonly endpoint: string;
  readonly issuer: Option.Option<IssuerSettingValue>;
  readonly refuse: readonly string[];
  readonly reserved: ReservedValue;
  readonly relays: readonly RelaySettingValue[];
  readonly roleAllowlist?: readonly string[];
  readonly secretsCommand: string;
  readonly serviceDid: string;
  readonly signerNames?: readonly string[];
  readonly state: string;
  readonly threadRouting?: readonly ThreadRoutingValue[];
  readonly turnRecords?: boolean;
}

export class Settings extends Context.Service<Settings, SettingsValue>()(
  "pi-ratking/Settings"
) {}

export class NotConfigured extends Schema.TaggedError<NotConfigured>()(
  "NotConfigured",
  { reason: Schema.String }
) {}

const notConfigured = (reason: string) => () => new NotConfigured({ reason });

export const readConfig = Effect.fn("RatKing.readConfig")(
  function* readConfig() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const source = yield* secretSource.pipe(
      Effect.mapError(notConfigured("Invalid secret source"))
    );

    const configured = yield* Config.option(
      Config.String("RATKING_CONFIG")
    ).pipe(Effect.mapError(notConfigured("RATKING_CONFIG is unreadable")));

    if (
      source === "systemd" &&
      (!Option.isSome(configured) || !path.isAbsolute(configured.value))
    ) {
      return yield* notConfigured(
        "Systemd mode requires an explicit absolute RATKING_CONFIG"
      )();
    }

    const home =
      source === "systemd"
        ? undefined
        : yield* Config.String("HOME").pipe(
            Effect.mapError(notConfigured("HOME is unset"))
          );

    const file =
      Option.getOrUndefined(configured) ??
      path.join(home ?? "", ".config/rat-king/pi.json");

    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(notConfigured(`No Rat King config at ${file}`)));

    const config = yield* Schema.decodeEffect(Schema.fromJsonString(PiConfig))(
      text
    ).pipe(
      Effect.mapError(notConfigured(`Malformed Rat King config at ${file}`))
    );

    if (
      source === "systemd" &&
      ((config.directory !== undefined && !path.isAbsolute(config.directory)) ||
        config.documents?.some((document) => !path.isAbsolute(document)) ===
          true)
    ) {
      return yield* notConfigured(
        "Systemd mode requires absolute document and directory paths"
      )();
    }

    return { config, home };
  }
);

export const toolName = Effect.gen(function* resolveToolName() {
  const env = yield* Config.option(Config.schema(ToolName, "RATKING_TOOL"));

  if (Option.isSome(env)) {
    return env.value;
  }

  const configured = yield* readConfig().pipe(Effect.option);

  return Option.match(
    Option.flatMapNullishOr(configured, ({ config }) => config.toolName),
    { onNone: () => "ratking", onSome: (name) => name }
  );
}).pipe(Effect.orElseSucceed(() => "ratking"));

export const resolveTurnRecords = Effect.fn("RatKing.resolveTurnRecords")(
  function* resolveTurnRecords(config: Pick<PiConfigValue, "turnRecords">) {
    const override = yield* Config.option(
      Config.schema(Schema.Literals(["0", "1"]), "RATKING_TURN_RECORDS")
    ).pipe(
      Effect.mapError(notConfigured("RATKING_TURN_RECORDS must be 1 or 0"))
    );

    return Option.match(override, {
      onNone: () => config.turnRecords ?? false,
      onSome: (value) => value === "1",
    });
  }
);

export const resolveTurnOwner = Effect.fn("RatKing.resolveTurnOwner")(
  function* resolveTurnOwner() {
    const turnOwner = yield* Config.option(Config.String("RATKING_TURN_OWNER"));

    const owner = Option.isSome(turnOwner)
      ? turnOwner
      : yield* Config.option(Config.String("MUSTER_OWNER_NAME"));

    const own = yield* Config.option(Config.String("RATKING_NAME"));
    const printName = yield* Config.option(Config.String("RATKING_PRINT_NAME"));
    const name = Option.orElse(own, () => printName);

    return owner.pipe(
      Option.filter((value) => Option.getOrUndefined(name) !== value)
    );
  }
);

export const resolveAttentionLevers = Effect.fn(
  "RatKing.resolveAttentionLevers"
)(function* resolveAttentionLevers(
  config: Pick<PiConfigValue, "attentionLevers">
) {
  const override = yield* Config.option(
    Config.schema(Schema.Literals(["0", "1"]), "RATKING_ATTENTION")
  ).pipe(Effect.mapError(notConfigured("RATKING_ATTENTION must be 1 or 0")));

  return Option.match(override, {
    onNone: () => config.attentionLevers ?? false,
    onSome: (value) => value === "1",
  });
});

export const loadSettings = Effect.fn("RatKing.loadSettings")(
  function* loadSettings() {
    const path = yield* Path.Path;
    const { config, home } = yield* readConfig();

    if (
      home === undefined &&
      (config.state === undefined || !path.isAbsolute(config.state))
    ) {
      return yield* notConfigured(
        "Systemd mode requires an explicit absolute state path"
      )();
    }

    const state =
      config.state ?? path.join(home ?? "", ".local/state/rat-king/pi");

    const turnRecords = yield* resolveTurnRecords(config);
    const attentionLevers = yield* resolveAttentionLevers(config);

    const settings = Settings.of({
      askTimeoutMs: config.askTimeoutMs ?? 600_000,
      attentionLevers,
      didTemplate: config.didTemplate,
      directory: config.directory ?? path.join(state, "directory.json"),
      documents: config.documents ?? [],
      encrypt: config.encrypt ?? false,
      endpoint: config.endpoint,
      issuer: Option.fromNullishOr(config.issuer),
      refuse: config.refuse ?? [],
      relays: relaysOf(config.relay),
      reserved: config.reserved ?? {},
      secretsCommand: config.secretsCommand ?? "secrets",
      serviceDid: config.serviceDid,
      signerNames: config.signerNames ?? [],
      state,
      threadRouting: config.threadRouting ?? [],
      turnRecords,
    });

    if (config.alarmCrashDid !== undefined) {
      Object.assign(settings, { alarmCrashDid: config.alarmCrashDid });
    }

    if (config.ccDigestMinutes !== undefined) {
      Object.assign(settings, { ccDigestMinutes: config.ccDigestMinutes });
    }

    if (config.roleAllowlist !== undefined) {
      Object.assign(settings, { roleAllowlist: config.roleAllowlist });
    }

    return settings;
  }
);

export const settingsLayer = Layer.effect(Settings, loadSettings());
