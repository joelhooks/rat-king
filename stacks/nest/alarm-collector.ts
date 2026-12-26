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
import { addressBreaches, CacheBreach } from "./alarm-cache.ts";
import type { CacheBreachValue } from "./alarm-cache.ts";
import { readClientVersions } from "./alarm-clients.ts";
import { alarmSourceMetadata } from "./alarm-config.ts";
import type { ReaderSourceValue } from "./alarm-config.ts";
import { collectInstanceHealth } from "./alarm-instances.ts";
import { readMaintenance } from "./alarm-maintenance.ts";
import {
  checkReaderClock,
  hostReads,
  readReaderFile,
} from "./alarm-reader-hosts.ts";
import type { ReaderWindowFacts } from "./alarm-reader-windows.ts";
import { collectRecallCanary } from "./alarm-recall.ts";
import { readRelay } from "./alarm-relay.ts";
import type { collectRelay } from "./alarm-relay.ts";
import { observeRestoreDrill } from "./alarm-restore-drill.ts";
import type { DeployMarker, WindowReceipt } from "./alarm-sources.ts";
import { AlarmFacts, sightReaders } from "./alarm-sources.ts";
import { probeUplink } from "./alarm-uplink.ts";
import type {
  UplinkFactValue,
  UplinkHoldSettingsValue,
} from "./alarm-uplink.ts";
import type { MailCheck, WakeTarget } from "./alarm-wakes.ts";
import { sourceStatuses } from "./alarm-watched.ts";
import { backupAlarmFacts } from "./backup-run.ts";
import { configDoctor } from "./config-doctor.ts";
import { decodeDigestHistoryLine } from "./digest-config.ts";
import type { HealthDigest } from "./health.ts";
import { connection } from "./nest-connection.ts";
import { ShipReceipt } from "./ship-config.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";
import { crashedReader } from "./turn-crash-record.ts";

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

const probeReaders = Effect.fn("Alarm.probeReaders")(
  function* probeReaders(source: {
    readonly dir: string;
    readonly ssh?: string;
  }) {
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
          Stream.runCollect
        ),
        handle.exitCode,
        Stream.runDrain(handle.stderr),
      ],
      { concurrency: "unbounded" }
    );

    if (code !== 0) {
      return yield* new FleetError({ reason: "Reader heartbeats unreadable" });
    }

    return lines;
  },
  Effect.scoped
);

export const collectReaderHeartbeats = Effect.fn(
  "Alarm.collectReaderHeartbeats"
)(
  function* readHeartbeats(
    source: ReaderSourceValue,
    windows: ReaderWindowFacts = {}
  ) {
    const raw =
      source.file === undefined
        ? yield* probeReaders(source)
        : yield* readReaderFile(source.file);

    const lines = yield* Schema.decodeEffect(
      Schema.Array(Schema.fromJsonString(HeartbeatLine))
    )(raw);

    const now = lines.find((line) => line.kind === "now");

    if (now === undefined || now.kind !== "now") {
      return yield* new FleetError({ reason: "Reader heartbeats unreadable" });
    }

    if (source.file !== undefined) {
      yield* checkReaderClock(now.now);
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
          host: source.host,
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

export const readHeartbeats = (source: ReaderSourceValue) =>
  collectReaderHeartbeats(source).pipe(Effect.map((value) => value.seen));

const observeReaders = (
  sources: NonNullable<StageConfigValue["alarm"]>["readerHeartbeats"]
) =>
  sources === undefined
    ? Effect.succeed({
        facts: null,
        failed: [],
        targets: undefined,
      })
    : Effect.forEach(
        sources,
        (source) => collectReaderHeartbeats(source).pipe(Effect.option),
        { concurrency: "unbounded" }
      ).pipe(
        Effect.map((hosts) => ({
          facts: {
            complete: hosts.every(Option.isSome),
            hosts: hostReads(sources, hosts.map(Option.isSome)),
            seen: hosts.flatMap((host) =>
              Option.match(host, {
                onNone: () => [],
                onSome: (value) => value.seen,
              })
            ),
          },
          failed: sources.flatMap(({ file, host }, index) =>
            file === undefined && Option.isNone(hosts[index] ?? Option.none())
              ? [`readers@${host}`]
              : []
          ),
          targets: hosts.flatMap((host) =>
            Option.match(host, {
              onNone: () => [],
              onSome: (value) => value.targets,
            })
          ),
        }))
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

export const DIGEST_MAX_AGE_MS = 5 * 3_600_000;

const DIGEST_CLOCK_SKEW_MS = 300_000;

const readDigest = Effect.fn("Alarm.readDigest")(
  function* readDigest(fs: FileSystem.FileSystem, file: string) {
    const last = (yield* fs.readFileString(file)).trim().split("\n").at(-1);

    const line = yield* decodeDigestHistoryLine(last ?? "");
    const age = (yield* Clock.currentTimeMillis) - Date.parse(line.at);

    return age >= -DIGEST_CLOCK_SKEW_MS && age <= DIGEST_MAX_AGE_MS
      ? line
      : yield* new FleetError({ reason: "Digest history is stale" });
  },
  (effect) => effect.pipe(Effect.timeout("30 seconds"), Effect.option)
);

const collectorPorts = { doctor: configDoctor };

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

const readerSwitches = ({
  readersHeldMail,
  readersLeasedOnly,
}: NonNullable<StageConfigValue["alarm"]>): Pick<
  typeof AlarmFacts.Type,
  "readersHeldMail" | "readersLeasedOnly"
> => ({
  ...(readersHeldMail === undefined ? undefined : { readersHeldMail }),
  ...(readersLeasedOnly === true ? { readersLeasedOnly } : undefined),
});

export const collectAlarmFacts = Effect.fn("Alarm.collect")(
  function* collectAlarmFacts<E, R, E2, R2, R3 = never, E4 = never, R4 = never>(
    config: StageConfigValue,
    health: Effect.Effect<HealthDigest, E, R>,
    deploy: Effect.Effect<typeof DeployMarker.Type | null, E2, R2>,
    wakeHealth: (
      readers: readonly (typeof WakeTarget.Type)[] | undefined
    ) => Effect.Effect<Pick<MailCheck, "cut" | "wakes">, never, R3> = () =>
      Effect.succeed({ wakes: null }),
    windows: Effect.Effect<
      readonly WindowReceiptValue[],
      E4,
      R4
    > = Effect.succeed([]),
    ports: {
      readonly doctor: typeof configDoctor;
      readonly liveness?: Effect.Effect<number, FleetError>;
      readonly relay?: typeof collectRelay;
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
        digest: readDigest(
          fs,
          `${config.runtime.RAT_KING_STATE_DIR}/health.jsonl`
        ),
        doctor: optionalMeasurement(sources.doctor, () =>
          probe("doctor", ports.doctor(config))
        ),
        frontDeskRelay: readRelay(config.alarm.frontDeskRelay, ports.relay),
        health: probe("health", health),
        instances: collectInstanceHealth(config.alarm.instances),
        liveness: observeLiveness(ports.liveness),
        maintenance: probe(
          "maintenance",
          readMaintenance(config.runtime.RAT_KING_STATE_DIR)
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

    const mail = yield* wakeHealth(observations.readers.targets);

    const healthy = Option.getOrNull(observations.health);

    const failed = [
      ...unavailable({
        deploy: observations.deploy,
        digest: observations.digest,
        health: observations.health,
        maintenance: observations.maintenance,
        receipts: observations.receipts,
        windows: observations.windows,
      }).filter((name) => !Object.hasOwn(sources, name)),
      ...livenessGap(observations.liveness),
      ...observations.readers.failed,
    ];

    return yield* Schema.decodeUnknownEffect(AlarmFacts)({
      ...metadata,
      backup: backupWindowOf(healthy),
      ...backupAlarmFacts(healthy, Option.getOrNull(observations.digest)),
      cacheBreaches: observations.cache.pipe(
        Option.map((breaches) =>
          addressBreaches(
            breaches,
            observations.readers.targets ?? [],
            config.alarm?.broadcast ?? ""
          )
        ),
        Option.getOrNull
      ),
      ...(ship.restart.churnLimit === undefined
        ? undefined
        : { churnLimit: ship.restart.churnLimit }),
      clientVersions: observations.clientVersions,
      deploy: Option.getOrNull(observations.deploy),
      deployKnown: Option.isSome(observations.deploy),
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
      frontDeskRelay: observations.frontDeskRelay,
      health: mailboxHealth(observations.liveness.status, healthy),
      instances: observations.instances,
      maintenance: Option.getOrElse(observations.maintenance, () => []),
      measurementFailed: failed.length > 0,
      readers: observations.readers.facts,
      ...readerSwitches(config.alarm),
      recallCanary: observations.recallCanary,
      receipts: Option.getOrElse(observations.receipts, () => []),
      receiptsKnown: Option.isSome(observations.receipts),
      restoreDrill: observations.restoreDrill,
      sessionsBackup: observations.sessionsBackup,
      slots: healthy?.storage.slots ?? null,
      sources: sourceStatuses(config.alarm),
      stopMemory: stopMemoryOf(healthy),
      ...uplinkFacts(observations.uplink),
      wakes: mail.wakes,
      ...(mail.cut === undefined ? undefined : { wakesCut: mail.cut }),
      windows: Option.getOrElse(observations.windows, () => []),
    }).pipe(
      Effect.mapError(
        () => new FleetError({ reason: "Alarm measurements unavailable" })
      )
    );
  }
);
