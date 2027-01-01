// @effect-diagnostics asyncFunction:off -- Select the external state directory before importing Alchemy, whose local store captures cwd.
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { AuthProvidersLive } from "alchemy/Auth/Registry";
import {
  Config,
  ConfigProvider,
  Console,
  Effect,
  FileSystem,
  Match,
  Predicate,
  Path,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";

import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import {
  credentialProvider,
  secretSource,
} from "../../packages/ratking-client/src/systemd-credentials.ts";
import { alarmReadings, alarmWorker } from "./alarm-command.ts";
import { alarmSourceMetadata, HostedTarget } from "./alarm-config.ts";
import { requireHostedReading } from "./alarm-hosted-collector.ts";
import { acknowledgeGap, resumeGap } from "./alarm-letter-collector.ts";
import {
  alarmCommand,
  stageAlarmCheck,
  alarmPlist,
  alarmUnit,
} from "./alarm-service.ts";
import { billingCommand } from "./billing-command.ts";
import { stageDoctor } from "./config-doctor.ts";
import { collectDigestWaitingMail } from "./digest-mail-collector.ts";
import { digest } from "./digest.ts";
import { drainCommand } from "./drain.ts";
import {
  frontDeskCommand,
  frontDeskServiceHealth,
} from "./front-desk-command.ts";
import { frontDeskReviewReason } from "./front-desk-journal.ts";
import { HealthOutputJson, summarize } from "./health.ts";
import { maintenanceCommand } from "./maintenance-command.ts";
import { mintHost } from "./mint-host.ts";
import { opsDigest, opsHealth, opsMailboxHealth } from "./ops-read.ts";
import { namedDrill, scheduledRestoreDrill } from "./restore-drill.ts";
import { restoreDrill } from "./restore.ts";
import { sealCommand, sealedSendCommand } from "./seal.ts";
import { sendCommand } from "./send.ts";
import { launchdPlist } from "./ship-command.ts";
import { shipJudgeCommand } from "./ship-judge.ts";
import { withShipLock } from "./ship-lock.ts";
import { FleetError, loadStageConfig, stageProvider } from "./stage-config.ts";
import { usageCommand } from "./usage.ts";

const alarmSelector = (flags: readonly string[]) =>
  flags.length === 0
    ? Effect.succeed(null)
    : Schema.decodeUnknownEffect(
        Schema.Tuple([
          Schema.Literal("--require-hosted"),
          HostedTarget.fields.name,
        ])
      )(flags).pipe(
        Effect.map(([, name]) => ({ name })),
        Effect.mapError(
          () =>
            new FleetError({
              reason:
                "Invalid hosted selector. Run alarm-check --require-hosted <name> with the configured agent name",
            })
        )
      );

const checkFlags = Effect.fn("Nest.checkFlags")(function* checkFlags(
  action: string,
  flags: readonly string[]
) {
  if (action === "ops-health") {
    const [flag, name, ...rest] = flags;

    if (rest.length === 0 && flag === "--service" && name === "mailbox") {
      return { service: "mailbox" } as const;
    }

    if (
      rest.length === 0 &&
      flag === "--name" &&
      name !== undefined &&
      !name.startsWith("--")
    ) {
      return { name };
    }

    return yield* refuse(
      "Expected ops-health --name <name> or ops-health --service mailbox"
    );
  }

  if (
    flags.length === 0 ||
    namedDrill(action, flags) ||
    [
      "alarm-ack-gap",
      "alarm-resume-gap",
      "restore-status",
      "restore-snapshot",
      "restore-reconcile",
      "restore-close",
      "ship-prepared",
      "provision",
      "mailbox",
      "maintenance",
    ].includes(action) ||
    (action === "health" &&
      flags.length === 2 &&
      flags[0] === "--previous" &&
      flags[1]?.startsWith("--") === false)
  ) {
    return null;
  }

  return yield* refuse("Unknown nest flags");
});

const program = Effect.gen(function* launcher() {
  const action = yield* Schema.decodeUnknownEffect(
    Schema.Literals([
      "stop",
      "prepare",
      "plan",
      "deploy",
      "backup",
      "health",
      "ship",
      "ship-prepared",
      "ship-plist",
      "alarm",
      "alarm-ack-gap",
      "alarm-resume-gap",
      "alarm-plist",
      "alarm-unit",
      "alarm-check",
      "alarm-worker",
      "maintenance",
      "digest",
      "ops-digest",
      "ops-health",
      "doctor",
      "mint-host",
      "provision",
      "mailbox",
      "restore",
      "restore-snapshot",
      "restore-reconcile",
      "restore-close",
      "restore-status",
      "restore-reader-probe",
      "restore-drill",
      "listeners",
      "destroy-plan",
      "destroy",
      "teardown-probe",
      "recover-delete",
    ])
  )(process.argv[2]).pipe(Effect.mapError(() => refuse("Unknown nest action")));

  const flags = process.argv.slice(3);

  const selector = yield* action === "alarm-check"
    ? alarmSelector(flags)
    : checkFlags(action, flags);

  const stageConfigPath = yield* Config.String("RAT_KING_STAGE_CONFIG");
  const config = yield* loadStageConfig;

  const provider = yield* stageProvider(config, {
    CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY,
    RAT_KING_SECRET_SOURCE: process.env.RAT_KING_SECRET_SOURCE,
  });

  if (config.runtime.RAT_KING_OFFLINE_PLAN === true && action !== "plan") {
    return yield* refuse("Offline shell supports plan only");
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const previous = flags[1] === undefined ? undefined : path.resolve(flags[1]);
  const resolvedConfigPath = path.resolve(stageConfigPath);
  const directory = path.resolve(config.runtime.RAT_KING_STATE_DIR);
  const root = path.resolve(import.meta.dirname, "../..");

  if (directory === root || directory.startsWith(`${root}/`)) {
    return yield* refuse("State must remain outside the public repository");
  }

  const readOnly =
    action === "restore-status" ||
    action === "ops-digest" ||
    action === "ops-health";

  if (!readOnly) {
    yield* fs.makeDirectory(directory, { mode: 0o700, recursive: true });
  }

  const canonical = yield* fs
    .realPath(directory)
    .pipe(
      Effect.mapError((error) =>
        readOnly && Predicate.isTagged(error.reason, "NotFound")
          ? new FleetError({ reason: "unavailable: state directory missing" })
          : error
      )
    );

  if (canonical === root || canonical.startsWith(`${root}/`)) {
    return yield* refuse("State resolves inside the public repository");
  }

  const callerDirectory = process.cwd();
  process.chdir(canonical);
  process.env.ALCHEMY_TELEMETRY_DISABLED = "1";

  const dispatch = Match.value(action).pipe(
    Match.when(Match.is("ship", "ship-prepared"), (mode) =>
      withShipLock(
        canonical,
        `${import.meta.dirname}/ship-worker.ts`,
        resolvedConfigPath,
        [mode, ...flags],
        callerDirectory
      )
    ),
    Match.when("alarm", () => alarmCommand(config, resolvedConfigPath)),
    Match.when("alarm-ack-gap", () => acknowledgeGap(config, flags)),
    Match.when("alarm-resume-gap", () => resumeGap(config, flags)),
    Match.when("maintenance", () => maintenanceCommand(config, flags)),
    Match.when("alarm-plist", () =>
      config.alarm?.launchd === undefined
        ? refuse("Alarm launchd configuration required")
        : Console.log(alarmPlist(config, resolvedConfigPath))
    ),
    Match.when("alarm-unit", () => {
      const unit = alarmUnit(config, resolvedConfigPath);

      return unit === ""
        ? refuse("Alarm systemd configuration required")
        : Console.log(unit);
    }),
    Match.when("ship-plist", () =>
      Effect.gen(function* printShipPlist() {
        if (config.ship === undefined) {
          return yield* refuse("Ship configuration required");
        }

        return yield* Console.log(launchdPlist(config, resolvedConfigPath));
      })
    ),
    Match.when("doctor", () =>
      stageDoctor(config).pipe(
        Effect.tap((facts) =>
          Effect.sync(() => {
            if (facts.status === "fail") {
              process.exitCode = 1;
            }
          })
        ),
        Effect.flatMap((facts) => Console.log(JSON.stringify(facts)))
      )
    ),
    Match.when("mint-host", () => mintHost(config)),
    Match.when("restore-drill", () => restoreDrill(config, "manual", flags[1])),
    Match.when(Match.is("provision", "mailbox"), () =>
      Effect.gen(function* mailboxCommand() {
        const mailbox = yield* Effect.tryPromise({
          catch: () => refuse("Mailbox import failed"),
          try: async () => await import("../../apps/mailbox/cli/main.ts"),
        });

        return yield* mailbox.runMailbox(
          action === "provision" ? ["provision", ...flags] : flags
        );
      })
    ),
    Match.orElse((operation) =>
      Effect.gen(function* runtimeCommand() {
        const runtime = yield* Effect.tryPromise({
          catch: () => refuse("Nest runtime import failed"),
          try: async () => await import("./runtime.ts"),
        });

        if (operation === "alarm-worker" || operation === "alarm-check") {
          if (config.ship === undefined) {
            return yield* new FleetError({
              reason:
                "Ship configuration missing. Configure ship and rerun the alarm command, using alarm-check --require-hosted <name> before activation",
            });
          }

          const marker = runtime.readAlarmDeployMarker(
            config.ship.restart.marker
          );

          const windows = runtime.readAlarmWindowReceipts(
            config.ship.restart.marker
          );

          if (operation === "alarm-worker") {
            return yield* alarmWorker(
              config,
              runtime.healthDigest(),
              marker,
              windows,
              runtime.mailboxStatus
            );
          }

          if (config.alarm === undefined) {
            return yield* new FleetError({
              reason:
                "Alarm configuration missing. Configure the alarm and rerun alarm-check or alarm-check --require-hosted <name> before activation",
            });
          }

          const readings = alarmReadings(
            config,
            runtime.healthDigest(),
            marker,
            windows,
            runtime.mailboxStatus
          );

          const checked = yield* stageAlarmCheck(
            config,
            selector !== null && "name" in selector
              ? requireHostedReading(config.alarm, selector.name, readings)
              : readings
          );

          return yield* Console.log(JSON.stringify(checked));
        }

        if (operation === "ops-digest") {
          return yield* opsDigest(
            config,
            runtime.healthDigest(undefined, config)
          );
        }

        if (operation === "digest") {
          return yield* digest(
            config,
            (prior) => runtime.healthDigest(prior, config),
            collectDigestWaitingMail(config)
          ).pipe(Effect.flatMap(Console.log));
        }

        if (operation === "ops-health") {
          if (selector === null) {
            return yield* refuse("Missing ops health selector");
          }

          const facts = runtime.healthDigest(undefined, config);

          return yield* "service" in selector
            ? opsMailboxHealth(facts, config.alarm)
            : opsHealth(config, selector.name, facts);
        }

        if (operation === "health") {
          const facts = yield* runtime.healthDigest(
            previous === undefined
              ? undefined
              : yield* fs.readFileString(previous),
            config
          );

          yield* Console.log(
            yield* Schema.encodeEffect(HealthOutputJson)({
              ...facts,
              ...alarmSourceMetadata(config.alarm),
            })
          );

          return yield* Console.error(summarize(facts));
        }

        return yield* runtime.run(operation, undefined, {}, flags);
      })
    )
  );

  return yield* dispatch.pipe(Effect.provide(ConfigProvider.layer(provider)));
});

const scriptCommand = () => {
  if (process.argv[2] === "restore-drill-weekly") {
    return scheduledRestoreDrill(process.argv[3]);
  }

  if (process.argv[2] === "ship-build") {
    return Effect.tryPromise({
      catch: () =>
        new FleetError({ reason: "Fleet build command unavailable" }),
      try: async () => await import("./ship-build.ts"),
    }).pipe(
      Effect.flatMap(({ shipBuildCommand }) =>
        shipBuildCommand(process.argv.slice(3))
      )
    );
  }

  if (process.argv[2] === "usage") {
    return usageCommand(process.argv.slice(3));
  }

  if (process.argv[2] === "ship-judge") {
    return shipJudgeCommand(process.argv.slice(3)).pipe(
      Effect.tap((code) =>
        Effect.sync(() => {
          process.exitCode = code;
        })
      )
    );
  }

  if (process.argv[2] === "throwaway") {
    return Effect.tryPromise({
      catch: () => new FleetError({ reason: "Throwaway command unavailable" }),
      try: async () => await import("./throwaway.ts"),
    }).pipe(
      Effect.flatMap(({ throwawayCommand }) =>
        throwawayCommand(process.argv.slice(3))
      )
    );
  }

  if (process.argv[2] === "billing-relay") {
    return billingCommand(process.argv.slice(3));
  }

  if (process.argv[2] === "hook-relay") {
    return Effect.tryPromise({
      catch: () => new FleetError({ reason: "Hook relay command unavailable" }),
      try: async () => await import("./hook-command.ts"),
    }).pipe(
      Effect.flatMap(({ hookCommand }) => hookCommand(process.argv.slice(3)))
    );
  }

  if (process.argv[2] === "ops-front-desk-send") {
    return frontDeskCommand(process.argv.slice(3)).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.catchIf(
        (error) => error.reason === frontDeskReviewReason,
        () =>
          Effect.gen(function* needsReview() {
            yield* Console.error(frontDeskReviewReason);
            process.exitCode = 65;
          })
      )
    );
  }

  if (
    process.argv[2] === "ops-health" &&
    process.argv[3] === "--service" &&
    process.argv[4] === "front-desk" &&
    process.argv.length === 5
  ) {
    return frontDeskServiceHealth;
  }

  if (process.argv[2] === "seal") {
    return sealCommand(process.argv.slice(3));
  }

  if (process.argv[2] === "send") {
    const flags = process.argv.slice(3);

    return flags.includes("--sealed")
      ? sealedSendCommand(flags)
      : Effect.gen(function* legacySend() {
          if ((yield* secretSource) === "systemd") {
            return yield* refuse(
              "Legacy send is disabled with systemd credentials"
            );
          }

          return yield* sendCommand(flags);
        });
  }

  if (process.argv[2] === "drain" || process.argv[2] === "ack") {
    return drainCommand(process.argv[2], process.argv.slice(3));
  }

  return program;
};

const main = Effect.gen(function* command() {
  return yield* scriptCommand();
});

NodeRuntime.runMain(
  main.pipe(
    Effect.provide([
      NodeServices.layer,
      AuthProvidersLive,
      ConfigProvider.layer(
        credentialProvider({
          CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY,
          RAT_KING_SECRET_SOURCE: process.env.RAT_KING_SECRET_SOURCE,
        })
      ),
    ])
  )
);
