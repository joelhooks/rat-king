import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { AuthProvidersLive } from "alchemy/Auth/Registry";
import {
  Clock,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { shellQuote } from "../../packages/alchemy-nest/src/ssh.ts";
import { HeartbeatJson } from "../../packages/ratking-client/src/reader-health.ts";
import { collectSessionsBackup } from "./alarm-backups.ts";
import { readClientVersions } from "./alarm-clients.ts";
import { alarmSourceMetadata } from "./alarm-config.ts";
import { collectInstanceHealth } from "./alarm-instances.ts";
import { readMaintenance } from "./alarm-maintenance.ts";
import type { ReaderWindowFacts } from "./alarm-reader-windows.ts";
import { collectRecallCanary } from "./alarm-recall.ts";
import { observeRestoreDrill } from "./alarm-restore-drill.ts";
import type { DeployMarker, WindowReceipt } from "./alarm-sources.ts";
import { AlarmFacts, CacheBreach, sightReaders } from "./alarm-sources.ts";
import { probeUplink } from "./alarm-uplink.ts";
import type {
  UplinkFactValue,
  UplinkHoldSettingsValue,
} from "./alarm-uplink.ts";
import type { WakeSighting, WakeTarget } from "./alarm-wakes.ts";
import { collectComms, commsSources } from "./comms.ts";
import { configDoctor } from "./config-doctor.ts";
import { FleetDigest } from "./digest-config.ts";
import type { HealthDigest } from "./health.ts";
import { connection } from "./nest-connection.ts";
import { ShipReceipt } from "./ship-config.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";
import { crashedReader } from "./turn-crash-record.ts";

type CacheBreachValue = typeof CacheBreach.Type;

type WindowReceiptValue = typeof WindowReceipt.Type;

const HeartbeatLine = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("now"), now: Schema.Finite }),
  Schema.Struct({
    alive: Schema.Boolean,
    kind: Schema.Literal("beat"),
    text: Schema.String,
  }),
]);

export const READER_PROBE_LIMIT = "30 seconds";

export const collectReaderHeartbeats = Effect.fn(
  "Alarm.collectReaderHeartbeats"
)(
  function* readHeartbeats(
    source: {
      readonly dir: string;
      readonly host: string;
      readonly ssh?: string;
    },
    windows: ReaderWindowFacts = {}
  ) {
    const fs = yield* FileSystem.FileSystem;

    const script = yield* fs.readFileString(
      new URL("reader-heartbeats.py", import.meta.url).pathname
    );

    const [command, args] =
      source.ssh === undefined
        ? ["python3", ["-I", "-c", script, source.dir]]
        : [
            "ssh",
            [
              "-o",
              "BatchMode=yes",
              "-o",
              "StrictHostKeyChecking=yes",
              "-o",
              "ConnectTimeout=5",
              "--",
              source.ssh,
              `python3 -I -c ${shellQuote(script)} ${shellQuote(source.dir)}`,
            ],
          ];

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, { stdin: "ignore" })
    );

    const [lines, code] = yield* Effect.all(
      [
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => line.length > 0),
          Stream.mapEffect((line) =>
            Schema.decodeEffect(Schema.fromJsonString(HeartbeatLine))(line)
          ),
          Stream.runCollect
        ),
        handle.exitCode,
        Stream.runDrain(handle.stderr),
      ],
      { concurrency: "unbounded" }
    );

    const now = lines.find((line) => line.kind === "now");

    if (code !== 0 || now === undefined || now.kind !== "now") {
      return yield* new FleetError({ reason: "Reader heartbeats unreadable" });
    }

    const beats = lines.flatMap((line) =>
      line.kind === "beat"
        ? Result.match(Schema.decodeResult(HeartbeatJson)(line.text), {
            onFailure: () => [],
            onSuccess: (beat) => [{ alive: line.alive, beat }],
          })
        : []
    );

    return {
      crashes: beats.flatMap(({ beat }) => {
        const record = crashedReader(beat, now.now, windows);

        return record === undefined || beat.owner === undefined
          ? []
          : [{ owner: beat.owner, record }];
      }),
      seen: sightReaders(source.host, beats, now.now),
      targets: beats.map(({ alive, beat }) => {
        const progress = [
          beat.lastConsumeOk,
          beat.leaseHeldSince,
          beat.leaseUntil ?? null,
        ].flatMap((at) => (at === null ? [] : [DateTime.toEpochMillis(at)]));

        return {
          alive,
          ...(progress.length === 0
            ? undefined
            : { lastProgressAt: Math.min(now.now, Math.max(...progress)) }),
          ...(beat.session === undefined
            ? undefined
            : { session: beat.session }),
          name: beat.name,
          owner: beat.owner ?? null,
        };
      }),
    };
  },
  Effect.scoped,
  (effect) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: READER_PROBE_LIMIT,
        orElse: () =>
          Effect.fail(
            new FleetError({ reason: "Reader heartbeats timed out" })
          ),
      }),
      Effect.mapError(
        () => new FleetError({ reason: "Reader heartbeats unavailable" })
      )
    )
);

export const readHeartbeats = (source: {
  readonly dir: string;
  readonly host: string;
  readonly ssh?: string;
}) => collectReaderHeartbeats(source).pipe(Effect.map((value) => value.seen));

const observeReaders = (
  sources: NonNullable<StageConfigValue["alarm"]>["readerHeartbeats"]
) =>
  sources === undefined
    ? Effect.succeed({ facts: null, failed: [], targets: undefined })
    : Effect.forEach(
        sources,
        (source) => collectReaderHeartbeats(source).pipe(Effect.option),
        { concurrency: "unbounded" }
      ).pipe(
        Effect.map((hosts) => {
          const complete = hosts.every(Option.isSome);

          return {
            facts: {
              complete,
              seen: hosts.flatMap((host) =>
                Option.match(host, {
                  onNone: () => [],
                  onSome: (value) => value.seen,
                })
              ),
            },
            failed: sources.flatMap((source, index) =>
              Option.isNone(hosts[index] ?? Option.none())
                ? [`readers@${source.host}`]
                : []
            ),
            targets: hosts.flatMap((host) =>
              Option.match(host, {
                onNone: () => [],
                onSome: (value) => value.targets,
              })
            ),
          };
        })
      );

const probe = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* measure() {
    const began = yield* Clock.currentTimeMillis;

    const exit = yield* Effect.exit(
      effect.pipe(Effect.timeoutOption("30 seconds"))
    );

    const value = Exit.isSuccess(exit) ? exit.value : Option.none<A>();

    if (Option.isNone(value)) {
      yield* Effect.logWarning(
        JSON.stringify({
          measurement: name,
          ms: (yield* Clock.currentTimeMillis) - began,
          reason: Exit.isSuccess(exit) ? "timeout" : "failed",
        })
      );
    }

    return value;
  });

const mailboxHealth = (
  liveness: Option.Option<number>,
  digest: HealthDigest | null
) => Option.getOrNull(liveness) ?? digest?.health.status ?? null;

const observeLiveness = (liveness?: Effect.Effect<number, FleetError>) =>
  liveness === undefined
    ? Effect.succeed({ measured: false, status: Option.none<number>() })
    : probe("liveness", liveness).pipe(
        Effect.map((status) => ({ measured: true, status }))
      );

const unavailable = (
  measured: Readonly<Record<string, Option.Option<unknown>>>
) =>
  Object.entries(measured)
    .filter(([, value]) => Option.isNone(value))
    .map(([name]) => name);

const livenessGap = (liveness: {
  readonly measured: boolean;
  readonly status: Option.Option<number>;
}) => (liveness.measured ? unavailable({ liveness: liveness.status }) : []);

const backupWindowOf = (digest: HealthDigest | null) => {
  const run = digest?.backup.lastRun ?? null;

  if (run === null || run.startedAt === null) {
    return null;
  }

  const start = DateTime.toEpochMillis(run.startedAt);

  if (run.endedAt === null || DateTime.toEpochMillis(run.endedAt) < start) {
    return { end: null, start };
  }

  return { end: DateTime.toEpochMillis(run.endedAt), start };
};

export const ROUTE_TABLE = "/proc/self/net/route";

const collectLiveUplink = (settings: UplinkHoldSettingsValue) =>
  probeUplink(
    settings,
    Effect.gen(function* readRoutes() {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.readFileString(ROUTE_TABLE);
    })
  );

const collectConfiguredUplink = (
  settings: UplinkHoldSettingsValue | undefined,
  collect = collectLiveUplink
) => (settings === undefined ? Effect.succeed(null) : collect(settings));

const uplinkFacts = (uplink: UplinkFactValue | null) =>
  uplink === null ? {} : { uplink };

const collectorPorts = { comms: collectComms, doctor: configDoctor };

export const withLiveness = (liveness?: Effect.Effect<number, FleetError>) =>
  liveness === undefined ? undefined : { ...collectorPorts, liveness };

const stopMemoryOf = (health: HealthDigest | null) =>
  health?.stopMemory ?? null;

const optionalMeasurement = <A, E, R>(
  status: "off" | undefined,
  read: () => Effect.Effect<Option.Option<A>, E, R>
) => (status === "off" ? Effect.succeed(Option.none<A>()) : read());

const readShipReceipts = (fs: FileSystem.FileSystem, path: string) =>
  fs.exists(path).pipe(
    Effect.flatMap((exists) =>
      exists
        ? fs
            .readFileString(path)
            .pipe(
              Effect.mapError(
                () =>
                  new FleetError({ reason: "Ship receipt history unavailable" })
              )
            )
        : Effect.fail(
            new FleetError({ reason: "Ship receipt history missing" })
          )
    ),
    Effect.flatMap((text) =>
      Effect.forEach(text.trim().split("\n").filter(Boolean), (line) =>
        Schema.decodeEffect(Schema.fromJsonString(ShipReceipt))(line)
      )
    ),
    Effect.timeout("30 seconds"),
    Effect.option
  );

const doctorEvidence = (
  status: "off" | undefined,
  result: Option.Option<{ readonly reasons: readonly string[] }>
) =>
  status === "off"
    ? []
    : Option.match(result, {
        onNone: () => ["config doctor did not finish within 30 seconds"],
        onSome: (reading) => reading.reasons,
      });

const collectLiveRestoreDrill = (path: string) =>
  observeRestoreDrill(
    path,
    connection.pipe(
      Layer.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, AuthProvidersLive)
      )
    )
  );

const collectConfiguredRestoreDrill = (
  path: string | undefined,
  collect = collectLiveRestoreDrill
) => (path === undefined ? Effect.succeed("off" as const) : collect(path));

export const collectAlarmFacts = Effect.fn("Alarm.collect")(
  function* collectAlarmFacts<E, R, E2, R2, R3 = never, E4 = never, R4 = never>(
    config: StageConfigValue,
    health: Effect.Effect<HealthDigest, E, R>,
    deploy: Effect.Effect<typeof DeployMarker.Type | null, E2, R2>,
    wakeHealth: (
      readers: readonly (typeof WakeTarget.Type)[] | undefined
    ) => Effect.Effect<
      readonly (typeof WakeSighting.Type)[] | null,
      never,
      R3
    > = () => Effect.succeed(null),
    windows: Effect.Effect<
      readonly WindowReceiptValue[],
      E4,
      R4
    > = Effect.succeed([]),
    ports: {
      readonly comms: typeof collectComms;
      readonly doctor: typeof configDoctor;
      readonly liveness?: Effect.Effect<number, FleetError>;
      readonly restoreDrill?: typeof collectLiveRestoreDrill;
      readonly uplink?: typeof collectLiveUplink;
    } = collectorPorts
  ) {
    if (config.alarm === undefined || config.ship === undefined) {
      return yield* new FleetError({
        reason: "Alarm and ship configuration required",
      });
    }

    const { ship } = config;
    const metadata = alarmSourceMetadata(config.alarm);
    const sources = metadata.alarmSources ?? {};
    const fs = yield* FileSystem.FileSystem;
    const now = yield* Clock.currentTimeMillis;

    const observations = yield* Effect.all(
      {
        cache: Option.match(Option.fromNullishOr(config.alarm.cacheHealth), {
          onNone: () =>
            Effect.succeed(Option.none<readonly CacheBreachValue[]>()),
          onSome: (file) =>
            fs.readFileString(file).pipe(
              Effect.map((text) =>
                text
                  .trim()
                  .split("\n")
                  .filter(Boolean)
                  .flatMap((line) =>
                    Result.match(
                      Schema.decodeResult(Schema.fromJsonString(CacheBreach))(
                        line
                      ),
                      { onFailure: () => [], onSuccess: (breach) => [breach] }
                    )
                  )
              ),
              Effect.timeout("30 seconds"),
              Effect.option
            ),
        }),
        clientVersions: readClientVersions(config.alarm.clientVersions),
        deploy: probe("deploy", deploy),
        digest: fs
          .exists(`${config.runtime.RAT_KING_STATE_DIR}/health.jsonl`)
          .pipe(
            Effect.flatMap((exists) =>
              exists
                ? fs.readFileString(
                    `${config.runtime.RAT_KING_STATE_DIR}/health.jsonl`
                  )
                : Effect.succeed("")
            ),
            Effect.flatMap((text) => {
              const last = text.trim().split("\n").at(-1);

              return last === undefined || last === ""
                ? Effect.succeed(null)
                : Schema.decodeEffect(Schema.fromJsonString(FleetDigest))(last);
            }),
            Effect.timeout("30 seconds"),
            Effect.option
          ),
        doctor: optionalMeasurement(sources.doctor, () =>
          probe("doctor", ports.doctor(config))
        ),
        health: probe("health", health),
        instances: collectInstanceHealth(config.alarm.instances),
        liveness: observeLiveness(ports.liveness),
        maintenance: probe(
          "maintenance",
          readMaintenance(config.runtime.RAT_KING_STATE_DIR)
        ),
        quarantine: optionalMeasurement(sources.quarantine, () =>
          Effect.all(
            commsSources(config.comms).map((source) =>
              ports.comms(source, now - 3_600_000, "quarantine")
            ),
            { concurrency: "unbounded" }
          ).pipe(
            Effect.map((counts) =>
              counts.reduce((total, count) => total + count.quarantined, 0)
            ),
            Effect.timeout("30 seconds"),
            Effect.option
          )
        ),
        readers: observeReaders(config.alarm.readerHeartbeats),
        recallCanary:
          config.alarm.recallCanary === undefined
            ? Effect.succeed("off" as const)
            : collectRecallCanary(config.alarm.recallCanary),
        receipts: optionalMeasurement(sources.receipts, () =>
          readShipReceipts(fs, ship.receipts)
        ),
        restoreDrill: collectConfiguredRestoreDrill(
          config.alarm.restoreDrillReceipt,
          ports.restoreDrill
        ),
        sessionsBackup:
          config.alarm.sessionsBackup === undefined
            ? Effect.succeed("off" as const)
            : collectSessionsBackup(config.alarm.sessionsBackup),
        uplink: collectConfiguredUplink(config.alarm.uplinkHold, ports.uplink),
        windows: probe("windows", windows),
      },
      { concurrency: "unbounded" }
    );

    const sightings = yield* wakeHealth(observations.readers.targets);

    const healthy = Option.getOrNull(observations.health);

    const failed = [
      ...unavailable({
        deploy: observations.deploy,
        digest: observations.digest,
        health: observations.health,
        maintenance: observations.maintenance,
        quarantine: observations.quarantine,
        receipts: observations.receipts,
        windows: observations.windows,
      }).filter((name) => !Object.hasOwn(sources, name)),
      ...livenessGap(observations.liveness),
      ...observations.readers.failed,
    ];

    return yield* Schema.decodeUnknownEffect(AlarmFacts)({
      ...metadata,
      backup: backupWindowOf(healthy),
      cacheBreaches: Option.getOrNull(observations.cache),
      ...(ship.restart.churnLimit === undefined
        ? undefined
        : { churnLimit: ship.restart.churnLimit }),
      clientVersions: observations.clientVersions,
      deploy: Option.getOrNull(observations.deploy),
      deployKnown: Option.isSome(observations.deploy),
      digest: Option.getOrNull(observations.digest)?.status ?? null,
      doctor: Option.getOrNull(observations.doctor)?.status === "ok",
      doctorFinished:
        Option.isSome(observations.doctor) &&
        observations.doctor.value.status !== "warn",
      doctorReasons: doctorEvidence(sources.doctor, observations.doctor),
      entered:
        healthy?.services.celld?.activeEnterTimestamp === undefined ||
        healthy.services.celld.activeEnterTimestamp === null
          ? null
          : DateTime.toEpochMillis(healthy.services.celld.activeEnterTimestamp),
      failed,
      health: mailboxHealth(observations.liveness.status, healthy),
      instances: observations.instances,
      maintenance: Option.getOrElse(observations.maintenance, () => []),
      measurementFailed: failed.length > 0,
      quarantinedHour: Option.getOrNull(observations.quarantine),
      readers: observations.readers.facts,
      recallCanary: observations.recallCanary,
      receipts: Option.getOrElse(observations.receipts, () => []),
      receiptsKnown: Option.isSome(observations.receipts),
      restoreDrill: observations.restoreDrill,
      sessionsBackup: observations.sessionsBackup,
      slots: healthy?.storage.slots ?? null,
      stopMemory: stopMemoryOf(healthy),
      ...uplinkFacts(observations.uplink),
      wakes: sightings,
      windows: Option.getOrElse(observations.windows, () => []),
    }).pipe(
      Effect.mapError(
        () => new FleetError({ reason: "Alarm measurements unavailable" })
      )
    );
  }
);
