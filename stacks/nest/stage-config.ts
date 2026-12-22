import {
  Config,
  ConfigProvider,
  Effect,
  FileSystem,
  Option,
  Schema,
  SchemaIssue,
} from "effect";

import {
  CredentialSlot,
  credentialEnvironment,
  readCredentialEnvironment,
  SecretSourceMode,
} from "../../packages/ratking-client/src/systemd-credentials.ts";
import { AlarmSettings } from "./alarm-config.ts";
import { HookSettings } from "./hook-config.ts";
import { WeeklyRestoreDrill } from "./restore-drill-units.ts";
import { ShipAttempt, ShipSettings } from "./ship-config.ts";

const Text = Schema.NonEmptyString;

const OptionalText = Schema.optionalKey(Text);

const OptionalBoolean = Schema.optionalKey(Schema.Boolean);

export const RuntimeConfig = Schema.Struct({
  HOME: Text,
  MODEL_GATEWAY_BASE_URL: OptionalText,
  MODEL_GATEWAY_MODEL: Schema.optionalKey(
    Schema.Literals(["gpt-6-sol", "claude-opus-5-5"])
  ),
  RATS_NEST_INSTANCE: Text,
  RAT_KING_AGENT_DAILY_REQUESTS: OptionalText,
  RAT_KING_AGENT_MODEL: Schema.Literals(["faux", "gateway"]),
  RAT_KING_AGENT_NOTICE_DESK: OptionalText,
  RAT_KING_AGENT_SECRET_TEMPLATE: Text.check(Schema.isPattern(/\{agent\}/u)),
  RAT_KING_AGENT_STATUS_READER_DID: OptionalText,
  RAT_KING_AGENT_THREAD_ANSWERS: OptionalText,
  RAT_KING_AGENT_THREAD_WINDOW_MS: OptionalText,
  RAT_KING_AGENT_UNSETTLED_MS: OptionalText,
  RAT_KING_AGENT_WAKE_SINCE: OptionalText,
  RAT_KING_BACKUP_ARCHIVE_ROOT: OptionalText,
  RAT_KING_BACKUP_ROOT: Text,
  RAT_KING_BUCKET: OptionalText,
  RAT_KING_BUCKET_FSYNC: OptionalBoolean,
  RAT_KING_CELLS_MIRROR: Schema.optionalKey(
    Schema.Literals(["seed", "resume"])
  ),
  RAT_KING_CLAUDE_SIDECAR: Schema.Boolean,
  RAT_KING_CLI_OUTPUT: Text,
  RAT_KING_COMMIT: Text,
  RAT_KING_DELEGATION: OptionalBoolean,
  RAT_KING_DOCUMENTS: Text,
  RAT_KING_ENDPOINT: Text,
  RAT_KING_HEALTH_BYTE_GROWTH: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0))
  ),
  RAT_KING_HEALTH_READER_DIDS: Schema.optionalKey(Schema.Array(Text)),
  RAT_KING_ISSUER_DID_TEMPLATE: OptionalText,
  RAT_KING_ISSUER_RESERVED: Schema.Array(Text),
  RAT_KING_LEASE_RESOLVERS: Schema.Array(Text),
  RAT_KING_LIVE_NODE: Text,
  RAT_KING_LOCAL_AGENT: OptionalText,
  RAT_KING_LOCAL_DID: OptionalText,
  RAT_KING_MIRROR_ROOT: OptionalText,
  RAT_KING_MODEL_GATEWAY_SECRET_NAME: OptionalText,
  RAT_KING_NAME_STATE_VIEWS: OptionalText,
  RAT_KING_OBSERVER_DIDS: Schema.Array(Text),
  RAT_KING_OFFLINE_PLAN: OptionalBoolean,
  RAT_KING_OPERATOR_DIDS: Schema.Array(Text),
  RAT_KING_OPERATOR_IDENTITY: Text,
  RAT_KING_RECOVER_STATE: OptionalBoolean,
  RAT_KING_REMOTE_AGENT: OptionalText,
  RAT_KING_REMOTE_DID: OptionalText,
  RAT_KING_SECRET_SOURCE: Schema.optionalKey(SecretSourceMode),
  RAT_KING_SERVICE_DID: Text,
  RAT_KING_SIDECAR_OUTPUT: OptionalText,
  RAT_KING_SLICE_MEMORY_MAX: Text,
  RAT_KING_STAGE: Schema.Literals(["proof", "pilot", "fleet"]),
  RAT_KING_START_APPROVED: OptionalBoolean,
  RAT_KING_STATE_DIR: Text,
  RAT_KING_VERSION: Text,
});

const DoctorHost = Schema.Struct({
  config: Schema.optionalKey(Text),
  node: Schema.optionalKey(Text),
});

export const StageConfig = Schema.Struct({
  alarm: Schema.optionalKey(AlarmSettings),
  doctor: Schema.optionalKey(
    Schema.Struct({
      primary: DoctorHost,
      secondary: Schema.optionalKey(
        Schema.Struct({ ...DoctorHost.fields, ssh: Text })
      ),
    })
  ),
  hooks: Schema.optionalKey(HookSettings),
  mintHost: Schema.optionalKey(
    Schema.Struct({
      did: Text,
      node: Text,
      secretName: Text,
      ssh: Text,
    })
  ),
  restoreDrill: Schema.optionalKey(
    Schema.Struct({
      bucket: Text.check(
        Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u)
      ),
      celld: Text,
      isolationScope: Schema.optionalKey(Schema.Literals(["system", "user"])),
      knownDid: Text,
      knownName: Text,
      messageDid: Text,
      node: Text,
      receipts: Text,
      scratchParent: Text,
      volumeMax: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      weed: Text,
      weekly: Schema.optionalKey(WeeklyRestoreDrill),
    })
  ),
  runtime: RuntimeConfig,
  ship: Schema.optionalKey(ShipSettings),
  shipAttempt: Schema.optionalKey(ShipAttempt),
});

export type StageConfigValue = typeof StageConfig.Type;

export class FleetError extends Schema.TaggedError<FleetError>()("FleetError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export const RETIRED_KEYS: readonly {
  readonly key: string;
  readonly path: readonly string[];
}[] = [
  { key: "minIntervalHours", path: ["ship", "restart"] },
  { key: "comms", path: [] },
  { key: "quarantine", path: ["alarm", "sources"] },
];

const JsonObject = Schema.Record(Schema.String, Schema.Json);

export type JsonDocument = typeof JsonObject.Type;

const asNode = Schema.decodeUnknownOption(JsonObject);

const dropKey = (
  node: JsonDocument,
  path: readonly string[],
  key: string
): Option.Option<JsonDocument> => {
  const [head, ...rest] = path;

  if (head === undefined) {
    return key in node
      ? Option.some(
          Object.fromEntries(
            Object.entries(node).filter(([name]) => name !== key)
          )
        )
      : Option.none();
  }

  return Option.fromNullishOr(node[head]).pipe(
    Option.flatMap(asNode),
    Option.flatMap((child) => dropKey(child, rest, key)),
    Option.map((next) => ({ ...node, [head]: next }))
  );
};

export const dropRetiredKeys = (document: JsonDocument) => {
  const retired: string[] = [];
  let value = document;

  for (const { key, path } of RETIRED_KEYS) {
    const dropped = dropKey(value, path, key);

    if (Option.isSome(dropped)) {
      retired.push([...path, key].join("."));
      ({ value } = dropped);
    }
  }

  return { retired, value };
};

const formatIssue = SchemaIssue.makeFormatterDefault();

export const causeDetail = (cause: { readonly _tag: string }): string =>
  Schema.isSchemaError(cause)
    ? formatIssue(cause.issue).replaceAll(/\s*\n\s*/gu, " ")
    : cause._tag;

const invalid = (cause: { readonly _tag: string }) =>
  new FleetError({
    reason: `Invalid stage configuration: ${causeDetail(cause)}`,
  });

export const loadStageConfig = Effect.gen(function* loadStageConfig() {
  const location = yield* Config.String("RAT_KING_STAGE_CONFIG");
  const fs = yield* FileSystem.FileSystem;

  const document = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(JsonObject)
  )(yield* fs.readFileString(location)).pipe(Effect.mapError(invalid));

  const { retired, value } = dropRetiredKeys(document);

  for (const key of retired) {
    yield* Effect.logWarning(
      `Stage configuration key ${key} is retired and ignored; remove ${key} from the stage file`
    );
  }

  return yield* Schema.decodeUnknownEffect(StageConfig)(value, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(invalid));
});

const invalidSlotField = (config: StageConfigValue) => {
  const { alarm, mintHost, runtime, ship } = config;

  const slots = {
    "alarm.hostedReaderSecret": alarm?.hostedReaderSecret,
    "alarm.notify.secret": alarm?.notify.secret,
    "alarm.push.secret": alarm?.push?.secret,
    "mintHost.secretName": mintHost?.secretName,
    "runtime.RAT_KING_AGENT_SECRET_TEMPLATE":
      runtime.RAT_KING_AGENT_SECRET_TEMPLATE.replaceAll("{agent}", "example"),
    "runtime.RAT_KING_MODEL_GATEWAY_SECRET_NAME":
      runtime.RAT_KING_MODEL_GATEWAY_SECRET_NAME,
    "runtime.RAT_KING_OPERATOR_IDENTITY": runtime.RAT_KING_OPERATOR_IDENTITY,
    "ship.notify.secret": ship?.notify.secret,
  };

  return Object.entries(slots).find(
    ([, slot]) => slot !== undefined && !Schema.is(CredentialSlot)(slot)
  )?.[0];
};

export const stageProvider = Effect.fn("Nest.stageProvider")(
  function* stageProvider(
    config: StageConfigValue,
    env: Parameters<typeof credentialEnvironment>[0]
  ) {
    const configured = config.runtime.RAT_KING_SECRET_SOURCE;
    const supplied = env.RAT_KING_SECRET_SOURCE;

    if (supplied !== undefined && !Schema.is(SecretSourceMode)(supplied)) {
      return yield* new FleetError({
        reason: "Invalid process credential source",
      });
    }

    if (
      configured !== undefined &&
      supplied !== undefined &&
      configured !== supplied
    ) {
      return yield* new FleetError({
        reason: "Process and stage credential sources disagree",
      });
    }

    if ((configured ?? supplied) === "systemd") {
      const invalidField = invalidSlotField(config);

      if (invalidField !== undefined) {
        return yield* new FleetError({
          reason: `Invalid systemd credential reference in ${invalidField}`,
        });
      }
    }

    return ConfigProvider.fromUnknown({
      ...config.runtime,
      ...credentialEnvironment(env),
      ALCHEMY_TELEMETRY_DISABLED: "1",
      RAT_KING_HEALTH_READER_DIDS: JSON.stringify(
        config.runtime.RAT_KING_HEALTH_READER_DIDS ?? []
      ),
      RAT_KING_ISSUER_RESERVED: JSON.stringify(
        config.runtime.RAT_KING_ISSUER_RESERVED
      ),
      RAT_KING_LEASE_RESOLVERS: JSON.stringify(
        config.runtime.RAT_KING_LEASE_RESOLVERS
      ),
      RAT_KING_OBSERVER_DIDS: JSON.stringify(
        config.runtime.RAT_KING_OBSERVER_DIDS
      ),
      RAT_KING_OPERATOR_DIDS: JSON.stringify(
        config.runtime.RAT_KING_OPERATOR_DIDS
      ),
      RAT_KING_RESTORE_DRILL_WEEKLY:
        config.restoreDrill?.weekly === undefined
          ? undefined
          : JSON.stringify({
              ...config.restoreDrill.weekly,
              node: config.restoreDrill.node,
              receipts: config.restoreDrill.receipts,
              scratchParent: config.restoreDrill.scratchParent,
            }),
      RAT_KING_SHIP_ATTEMPT:
        config.shipAttempt === undefined
          ? undefined
          : JSON.stringify(config.shipAttempt),
      RAT_KING_SHIP_CONFIG:
        config.shipAttempt === undefined ? undefined : JSON.stringify(config),
      RAT_KING_SHIP_MODE: config.shipAttempt !== undefined,
    });
  }
);

export const preparedStageProvider = (config: StageConfigValue) =>
  ConfigProvider.layer(
    Effect.gen(function* projectedShipConfig() {
      const env = yield* readCredentialEnvironment;
      const provider = yield* stageProvider(config, env);

      const stageFile = yield* Config.option(
        Config.String("RAT_KING_STAGE_CONFIG")
      );

      const entry = yield* Config.option(
        Config.String("RAT_KING_SHIP_RUNTIME_ENTRY")
      );

      return ConfigProvider.orElse(
        provider,
        ConfigProvider.fromUnknown({
          RAT_KING_SHIP_RUNTIME_ENTRY: Option.getOrUndefined(entry),
          RAT_KING_STAGE_CONFIG: Option.getOrUndefined(stageFile),
        })
      );
    })
  );
