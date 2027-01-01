import type { Path } from "effect";
import { Clock, Console, Effect, FileSystem, Ref, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { FetchHttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";

import type { SecretStore } from "../../apps/mailbox/cli/secrets.ts";
import { secretStoreLayer } from "../../apps/mailbox/cli/secrets.ts";
import { collectAlarmFacts, withLiveness } from "./alarm-collector.ts";
import { readSleepDrops } from "./alarm-desk-sleep.ts";
import {
  alarmFailure,
  alarmStep,
  checkAlarmWorkerHealth,
  nextAlarmHeartbeat,
  readAlarmHeartbeat,
  withFailedLookups,
  writeAlarmHeartbeat,
} from "./alarm-heartbeat.ts";
import { askHeldMail } from "./alarm-held-mail-collector.ts";
import { reportHeldMail, reportUnlisted } from "./alarm-held-mail.ts";
import { hostedProbe } from "./alarm-hosted-collector.ts";
import { readAlarmJournal, saveAlarmJournal } from "./alarm-journal.ts";
import {
  checkMailboxFeed,
  lastMailboxFeed,
  trafficOutbox,
} from "./alarm-letter-collector.ts";
import {
  checkAlarmDirectory,
  deskWakeMail,
  prepareAlarmDeliveries,
  prepareMaintenanceNotice,
  sendAlarmDelivery,
  withAlarmMailTransport,
} from "./alarm-mail.ts";
import { nameLookup } from "./alarm-name-lookup.ts";
import {
  ALARM_INTERVAL_MS,
  alarmCycleReporter,
  alarmRecipientReporter,
  alarmCycleStatus,
  alarmDeliveryRetry,
  recordDirectoryFault,
  recordWorkFailure,
  runAlarmPass,
  runAlarmWork,
  sendSystemdWatchdog,
} from "./alarm-pass.ts";
import { collectPush, dispatchPush, loadAlarmPush } from "./alarm-push.ts";
import { updateReaderWindows } from "./alarm-reader-windows.ts";
import type { ReaderWindowObservation } from "./alarm-reader-windows.ts";
import type {
  AlarmFacts,
  DeployMarker,
  WindowReceipt,
} from "./alarm-sources.ts";
import { observeAlarms } from "./alarm-sources.ts";
import {
  checkWakeHealth,
  collectDeskWakeHealth,
} from "./alarm-wake-collector.ts";
import { watchSources } from "./alarm-watched.ts";
import {
  AlarmJournal,
  deskWakeReadings,
  firingKeys,
  recipientNames,
  runAlarmCycle,
  withReaderHosts,
} from "./alarm.ts";
import type { AlarmPorts, AlarmJournalValue } from "./alarm.ts";
import type { HealthDigest } from "./health.ts";
import { rotateLogs } from "./log-rotation.ts";
import { deliverMaintenance, ingestMaintenance } from "./maintenance-inbox.ts";
import {
  publishDeskWakeStatus,
  publishMaintenanceStatus,
} from "./maintenance-status.ts";
import { execute, runnerDrift } from "./ship-command.ts";
import { FleetError } from "./stage-config.ts";
import type { StageConfigValue } from "./stage-config.ts";
import { watchReaderCrashes } from "./turn-crashes.ts";

export { alarmPlist } from "./alarm-service.ts";

export { readAlarmJournal } from "./alarm-journal.ts";

type TrackStep = (pending: string) => void;

const missingOf = (facts: typeof AlarmFacts.Type) => [
  ...new Set([
    ...(facts.failed ?? []),
    ...(facts.readers?.hosts ?? []).flatMap(({ host, read }) =>
      read ? [] : [`readers@${host}`]
    ),
  ]),
];

const reportMissing = (facts: typeof AlarmFacts.Type) =>
  missingOf(facts).length === 0
    ? Effect.void
    : Console.log(
        JSON.stringify({
          health: facts.health,
          measurementsUnavailable: missingOf(facts),
        })
      );

export const runAlarmMaintenanceCycle = <A, E, R, IE, IR, NE, NR>(
  cycle: Effect.Effect<A, E, R>,
  ingest: Effect.Effect<void, IE, IR>,
  notices: Effect.Effect<void, NE, NR>,
  onFailure: (failure: FleetError) => void
) => {
  const step = <Failure, Requirements>(
    name: "maintenance.inbox" | "maintenance.notices",
    operation: Effect.Effect<void, Failure, Requirements>
  ) =>
    alarmStep(name, Effect.timeout(operation, "10 seconds")).pipe(
      Effect.tapError((failure) =>
        Effect.sync(() => {
          onFailure(failure);
        })
      ),
      Effect.tapError(({ reason }) =>
        Console.error(`${reason}; input values withheld`)
      ),
      Effect.ignore
    );

  return step("maintenance.inbox", ingest).pipe(
    Effect.andThen(
      Effect.all([cycle, step("maintenance.notices", notices)], {
        concurrency: "unbounded",
      })
    ),
    Effect.map(([value]) => value)
  );
};

export const alarmWorker = Effect.fn("Alarm.worker")(
  function* alarmWorker<E, R, E2, R2, E4 = never, R4 = never>(
    config: StageConfigValue,
    health: Effect.Effect<HealthDigest, E, R>,
    deploy: Effect.Effect<typeof DeployMarker.Type | null, E2, R2>,
    windows?: Effect.Effect<readonly (typeof WindowReceipt.Type)[], E4, R4>,
    liveness?: Effect.Effect<number, FleetError>
  ) {
    if (
      config.alarm?.enabled !== true ||
      process.env.RAT_KING_ALARM_WORKER !== "locked"
    ) {
      return yield* new FleetError({
        reason:
          "Alarm worker requires enabled configuration and the lock-owning launcher",
      });
    }

    const settings = config.alarm;
    const hosted = hostedProbe(config);
    const { maintenanceInbox, page } = settings;
    const launch = settings.systemd ?? settings.launchd;
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.realPath(config.runtime.RAT_KING_STATE_DIR);

    if ((yield* fs.stat(directory)).mode % 0o1000 !== 0o700) {
      return yield* new FleetError({
        reason: "Alarm state directory must be private",
      });
    }

    const readerWindows = yield* Ref.make<ReaderWindowObservation | null>(null);
    const push = yield* loadAlarmPush(settings.push);

    yield* watchReaderCrashes(config, directory, Ref.get(readerWindows));

    let encoded = "";

    const save = Effect.fn("Alarm.save")(function* save(
      state: AlarmJournalValue
    ) {
      const next = yield* Schema.encodeEffect(
        Schema.fromJsonString(AlarmJournal)
      )(state);

      if (next !== encoded) {
        yield* saveAlarmJournal(directory, state);
        encoded = next;
      }
    });

    const unavailable = Console.error(
      "Alarm operation unavailable; input values withheld"
    );

    const drifted = yield* runnerDrift(config.ship?.checkpoint);
    const retryDelivery = alarmDeliveryRetry();
    let heartbeat = yield* readAlarmHeartbeat(directory);

    const lookup = yield* nameLookup;
    const reportCycle = alarmCycleReporter();
    const reportRecipients = alarmRecipientReporter(recipientNames(settings));

    const pass = Effect.fn("Alarm.pass")(function* pass(track: TrackStep) {
      yield* rotateLogs(
        [launch.outputLog, launch.errorLog],
        yield* Clock.currentTimeMillis
      );

      if (yield* drifted) {
        yield* Console.log(
          JSON.stringify({
            runner: "code changed; exiting for supervisor restart",
          })
        );

        return false;
      }

      const status = alarmCycleStatus();

      const notification = <A, Failure, Requirements>(
        step: Parameters<typeof alarmStep>[0],
        operation: Effect.Effect<A, Failure, Requirements>
      ) =>
        alarmStep(step, operation).pipe(
          Effect.tapError((failure) =>
            Effect.sync(() => {
              status.outcome = alarmFailure(failure);
            })
          )
        );

      const cycle = Effect.gen(function* cycle() {
        track("journal-read");

        const prior = yield* alarmStep(
          "journal.read",
          readAlarmJournal(directory)
        );

        const facts = Effect.all(
          [
            hosted,
            checkMailboxFeed(config),
            collectAlarmFacts(
              config,
              health,
              deploy,
              (readers) =>
                checkWakeHealth(
                  config,
                  readers,
                  prior.sources.wakeTargets,
                  lookup
                ),
              windows,
              withLiveness(liveness)
            ),
          ],
          { concurrency: "unbounded" }
        ).pipe(
          Effect.map(([extra, feed, measured]) => ({
            ...measured,
            ...extra,
            ...feed,
          })),
          Effect.flatMap((collected) =>
            askHeldMail(config, prior.sources.heldReaders, collected).pipe(
              Effect.map((held) => ({ ...collected, ...held }))
            )
          ),
          (effect) => alarmStep("facts.collect", effect),
          Effect.tap((observed) =>
            Effect.gen(function* reportFacts() {
              const observedAt = yield* Clock.currentTimeMillis;

              yield* Ref.update(readerWindows, (previous) =>
                updateReaderWindows(previous, observed, observedAt)
              );

              yield* reportMissing(observed);
              yield* reportHeldMail(observed, observedAt);
              yield* reportUnlisted(observed, observedAt);

              if (observed.hosted?.status === null) {
                yield* Console.log(
                  JSON.stringify({
                    hosted: observed.hosted.name,
                    reason:
                      observed.hosted.reason ?? "Hosted status unavailable",
                    status: "unknown",
                  })
                );
              }
            })
          )
        );

        const pagePort =
          page === undefined
            ? undefined
            : (text: string) =>
                execute(
                  page.node,
                  [page.script, "--kind", "needs_joel", text],
                  directory
                ).pipe(
                  Effect.timeout("10 seconds"),
                  Effect.flatMap((result) =>
                    result.code === 0
                      ? Schema.decodeEffect(
                          Schema.fromJsonString(
                            Schema.Struct({ ok: Schema.Literal(true) })
                          )
                        )(result.output).pipe(
                          Effect.asVoid,
                          Effect.mapError(
                            () =>
                              new FleetError({
                                reason: "Alarm page not accepted",
                              })
                          )
                        )
                      : Effect.fail(
                          new FleetError({ reason: "Alarm page failed" })
                        )
                  ),
                  Effect.mapError(
                    () => new FleetError({ reason: "Alarm page unavailable" })
                  ),
                  (effect) => notification("notifications.page", effect)
                );

        const ports: AlarmPorts<
          | FileSystem.FileSystem
          | HttpClient.HttpClient
          | Path.Path
          | SecretStore
          | ChildProcessSpawner.ChildProcessSpawner
        > = {
          deskWake:
            maintenanceInbox === undefined
              ? deskWakeMail(config)
              : {
                  ...deskWakeMail(config),
                  drops: (seen, now) =>
                    readSleepDrops(
                      {
                        alarmGid: process.getegid?.(),
                        inbox: maintenanceInbox,
                      },
                      seen,
                      now
                    ),
                },
          prepare: (key, to, text, over) =>
            prepareAlarmDeliveries(config, key, to, text, over).pipe(
              Effect.timeout("8 seconds"),
              Effect.mapError(
                () =>
                  new FleetError({
                    reason: "Alarm notification preparation failed",
                  })
              ),
              (effect) => notification("notifications.prepare", effect)
            ),
          save: (state) => alarmStep("journal.write", save(state)),
          send: (delivery) =>
            retryDelivery(
              status,
              delivery.recipient,
              sendAlarmDelivery(config, delivery)
            ),
          traffic: trafficOutbox(config),
          unavailable: Effect.suspend(() =>
            Console.error(`${status.outcome}; input values withheld`)
          ),
        };

        track("desk-wake-facts-notifications");

        const main = runAlarmCycle(
          prior,
          facts,
          (names, round) => collectDeskWakeHealth(config, names, round),
          settings,
          pagePort === undefined ? ports : { ...ports, page: pagePort }
        );

        if (push === null || settings.push === undefined) {
          yield* main;

          return;
        }

        const [journal, seen] = yield* Effect.all(
          [main, collectPush(config, settings.push.names)],
          { concurrency: "unbounded" }
        );

        track("push-dispatch");

        yield* dispatchPush(
          journal.pushAttempts ?? {},
          seen,
          push,
          (pushAttempts) => save({ ...journal, pushAttempts })
        );
      });

      const run =
        maintenanceInbox === undefined
          ? cycle
          : runAlarmMaintenanceCycle(
              cycle,
              ingestMaintenance({
                alarmGid: process.getegid?.(),
                desk: settings.musterDesk,
                directory,
                inbox: maintenanceInbox,
                instances: (settings.instances ?? []).map(({ name }) => name),
              }),
              deliverMaintenance(directory, {
                prepare: (text) =>
                  prepareMaintenanceNotice(config, settings.musterDesk, text),
                send: (receipt) =>
                  sendAlarmDelivery(config, receipt, "maintenance"),
                unavailable: Console.error(
                  "Alarm maintenance notice unavailable; input values withheld"
                ),
              }),
              (failure) => {
                status.outcome = alarmFailure(failure);
              }
            );

      track("alarm-transport-and-maintenance");

      yield* runAlarmWork(run.pipe(withAlarmMailTransport), (error) =>
        Console.error(
          `${recordWorkFailure(status, error)}; input values withheld`
        )
      );
      track("directory-check");

      yield* checkAlarmDirectory(settings.notify.directory).pipe(
        Effect.timeout("5 seconds"),
        Effect.catch(() => {
          recordDirectoryFault(status);

          return Console.error(
            "Alarm directory missing, empty or unreadable; no notice can be sent"
          );
        })
      );

      track("heartbeat-write");

      const gap = yield* lookup.takeGap;

      if (gap !== null) {
        yield* Console.error(
          JSON.stringify({ alarm: "reader-lookups-failed", ...gap })
        );
      }

      heartbeat = withFailedLookups(
        nextAlarmHeartbeat(
          heartbeat,
          yield* Clock.currentTimeMillis,
          status.outcome
        ),
        heartbeat,
        gap
      );
      yield* writeAlarmHeartbeat(directory, heartbeat).pipe(
        Effect.catch(() => unavailable)
      );

      track("maintenance-status");

      yield* publishMaintenanceStatus(settings, directory, heartbeat).pipe(
        Effect.timeout("2 seconds"),
        Effect.catch(() =>
          Console.error(
            "Maintenance status export unavailable; input values withheld"
          )
        )
      );

      yield* readAlarmJournal(directory).pipe(
        Effect.flatMap((journal) =>
          publishDeskWakeStatus(settings, journal.wakeOnMail)
        ),
        Effect.timeout("2 seconds"),
        Effect.catch(() =>
          Console.error(
            "Desk wake status export unavailable; input values withheld"
          )
        )
      );

      yield* checkAlarmWorkerHealth(heartbeat);

      return true;
    });

    for (;;) {
      const started = yield* Clock.currentTimeMillis;
      const reportStarted = yield* Clock.monotonicTimeNanos;
      yield* reportRecipients();

      const completed = yield* runAlarmPass(pass, {
        notify: sendSystemdWatchdog,
        notifySocket: process.env.NOTIFY_SOCKET,
      });

      if (!completed) {
        return yield* Effect.void;
      }

      yield* reportCycle(reportStarted);

      const elapsed = (yield* Clock.currentTimeMillis) - started;
      yield* Effect.sleep(Math.max(0, ALARM_INTERVAL_MS - elapsed));
    }
  },
  Effect.scoped,
  (effect) =>
    effect.pipe(Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]))
);

export const alarmReadings = Effect.fn("Alarm.readings")(
  function* alarmReadings<E, R, E2, R2, E4 = never, R4 = never>(
    config: StageConfigValue,
    health: Effect.Effect<HealthDigest, E, R>,
    deploy: Effect.Effect<typeof DeployMarker.Type | null, E2, R2>,
    windows?: Effect.Effect<readonly (typeof WindowReceipt.Type)[], E4, R4>,
    liveness?: Effect.Effect<number, FleetError>
  ) {
    const fs = yield* FileSystem.FileSystem;

    const prior = yield* readAlarmJournal(
      yield* fs.realPath(config.runtime.RAT_KING_STATE_DIR)
    );

    const hosted = hostedProbe(config);
    const lookup = yield* nameLookup;

    const facts = yield* collectAlarmFacts(
      config,
      health,
      deploy,
      (readers) =>
        checkWakeHealth(config, readers, prior.sources.wakeTargets, lookup),
      windows,
      withLiveness(liveness)
    );

    const checked = {
      ...facts,
      ...(yield* hosted),
      ...(yield* lastMailboxFeed(config)),
    };

    const held = yield* askHeldMail(config, prior.sources.heldReaders, checked);

    const now = yield* Clock.currentTimeMillis;

    const { readings, sources } = observeAlarms(
      prior.sources,
      { ...checked, ...held },
      now,
      firingKeys(prior)
    );

    return watchSources(
      withReaderHosts(facts, sources.readerHosts),
      { ...readings, ...deskWakeReadings(prior) },
      prior.sources.watch,
      now
    ).readings;
  },
  (effect) =>
    effect.pipe(Effect.provide([FetchHttpClient.layer, secretStoreLayer({})]))
);
