import { Clock, Duration, Effect, Schedule, Schema } from "effect";
import { transition } from "xstate";

import { HostError, must } from "../../packages/alchemy-nest/src/host-shell.ts";
import type { Interface } from "../../packages/alchemy-nest/src/host-shell.ts";
import {
  backupControl,
  maintenanceTimers,
  restartMaintenanceTimers,
} from "./backup-control.ts";
import { backupLifecycle } from "./backup-lifecycle.ts";
import {
  BUDGET_WARNING,
  precopyAlarmSeconds,
  precopyBudget,
  precopyLimit,
  precopyMaxLimit,
  snapshotBudget,
  snapshotLimit,
} from "./backup-limits.ts";
import type { PhaseBudget } from "./backup-limits.ts";
import { backupScript } from "./backup-script.ts";
import { archiveRootFlag } from "./backup-units.ts";

export {
  precopyLimit,
  precopyMaxLimit,
  snapshotLimit,
} from "./backup-limits.ts";

export const BackupInput = Schema.Struct({
  archiveRoot: Schema.optional(Schema.String),
  backupRoot: Schema.String,
  commit: Schema.String,
  dataRoot: Schema.String,
  healthUrl: Schema.optional(Schema.String),
  home: Schema.String,
  target: Schema.optional(Schema.Literals(["cells", "mailbox"])),
  version: Schema.String,
});

export const storeService = "rat-king-seaweedfs.service";

export const nodeService = "rat-king-celld.service";

const ArchiveBytes = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThan(0)
);

const SnapshotTree = Schema.Struct({
  bytes: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  epochPolicy: Schema.optional(
    Schema.Literals([
      "requested",
      "selected",
      "none-eligible",
      "selection-failed",
    ])
  ),
  omitEpochs: Schema.optional(Schema.Boolean),
});

const Snapshot = Schema.fromJsonString(
  Schema.Struct({
    celld: SnapshotTree,
    seaweedfs: SnapshotTree,
  })
);

const PendingName = Schema.String.check(
  Schema.isPattern(/^\.mailbox-publish-\d{8}T\d{6}\.\d{6}Z-[a-f0-9]{32}$/u)
);

const BackupName = Schema.String.check(
  Schema.isPattern(/^\d{8}T\d{6}\.\d{6}Z-[a-f0-9]{32}$/u)
);

export const stepLimit = Duration.seconds(60);

const preflightLimit = Duration.minutes(10);

const stagingCleanupLimit = Duration.minutes(5);

export const packLimit = (bytes: number) =>
  Duration.seconds(
    45 * 60 + 84 * Math.max(0, Math.ceil(bytes / 1_073_741_824) - 40)
  );

export const settleDelay = Duration.seconds(60);

export const healthWait = Duration.minutes(5);

export const publishWaitLimit = Duration.minutes(30);

export const idleCommand = ["nice", "-n", "19", "ionice", "-c3"] as const;

export const transferLimit = (bytes: number) =>
  Duration.seconds(120 + Math.ceil(bytes / 1_048_576));

const bounded = <A, E>(
  step: string,
  limit: Duration.Duration,
  effect: Effect.Effect<A, E>
) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: limit,
      orElse: () =>
        Effect.fail(
          new HostError({ operation: step, reason: "Backup step timed out" })
        ),
    }),
    Effect.tapError((failure) =>
      Effect.logError("BACKUP_STEP_FAILED", step, failure)
    )
  );

export const phase = <A, E, R>(
  name: string,
  effect: Effect.Effect<A, E, R>,
  budget?: PhaseBudget
) =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((began) =>
      effect.pipe(
        Effect.ensuring(
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((ended) => {
              const elapsedMs = ended - began;
              const recorded = Effect.log("BACKUP_PHASE", name, elapsedMs);

              return budget !== undefined &&
                elapsedMs > budget.ms * BUDGET_WARNING
                ? recorded.pipe(
                    Effect.andThen(
                      Effect.logWarning(
                        budget.warning,
                        `elapsedMs=${elapsedMs}`,
                        `budgetMs=${budget.ms}`
                      )
                    )
                  )
                : recorded;
            })
          )
        )
      )
    )
  );

export const startMailbox = (shell: Pick<Interface, "exec">) => {
  const ctl = (action: string, unit: string) =>
    backupControl(shell, action, unit);

  return Effect.gen(function* startUnits() {
    yield* phase(
      "start-store",
      ctl("start", storeService).pipe(
        Effect.andThen(ctl("is-active", storeService))
      )
    );
    yield* phase(
      "start-node",
      ctl("start", nodeService).pipe(
        Effect.andThen(ctl("is-active", nodeService))
      )
    );
  });
};

export const settle = (
  shell: Pick<Interface, "exec">,
  healthUrl: string | undefined,
  delay: Duration.Duration = settleDelay
) =>
  phase(
    "settle",
    Effect.gen(function* settled() {
      if (healthUrl !== undefined) {
        yield* must(shell, [
          "curl",
          "--fail",
          "--silent",
          "--output",
          "/dev/null",
          "--max-time",
          "10",
          healthUrl,
        ]).pipe(
          Effect.retry({ schedule: Schedule.spaced(Duration.seconds(2)) }),
          Effect.timeoutOrElse({
            duration: healthWait,
            orElse: () => Effect.logWarning("BACKUP_SETTLE_HEALTH_TIMEOUT"),
          })
        );
      }

      yield* Effect.sleep(delay);
    })
  );

const publishGate = Effect.fn("Nest.backup.publishGate")(function* publishGate(
  probe: Effect.Effect<string, HostError>
) {
  const [elapsed, timedOut] = yield* Effect.timed(
    probe.pipe(
      Effect.filterOrFail(
        (line) => line.trim() === "BACKUP_QUIET",
        () =>
          new HostError({
            operation: "publish-gate",
            reason: "No quiet signal",
          })
      ),
      Effect.retry({ schedule: Schedule.spaced(Duration.seconds(10)) }),
      Effect.as(false),
      Effect.timeoutOrElse({
        duration: publishWaitLimit,
        orElse: () => Effect.succeed(true),
      })
    )
  );

  const waitedMs = Math.round(Duration.toMillis(elapsed));
  const receipt = `BACKUP_PUBLISH_GATE waitedMs=${waitedMs} timedOut=${timedOut}`;
  yield* timedOut ? Effect.logWarning(receipt) : Effect.log(receipt);

  return { timedOut, waitedMs };
});

export const localArchivePath = (
  staging: string,
  archiveRoot: string | undefined
) =>
  archiveRoot === undefined
    ? `${staging}/mailbox.tar.gz`
    : `${archiveRoot}/${staging.slice(staging.lastIndexOf("/") + 1)}/mailbox.tar.gz`;

export const runBackup = Effect.fn("Nest.backup")(function* runBackup(
  shell: Pick<Interface, "exec">,
  input: typeof BackupInput.Type,
  settleFor: Duration.Duration = settleDelay
) {
  let state = backupLifecycle.resolveState({ context: {}, value: "preflight" });

  const checkpoint = (type: string) =>
    Effect.gen(function* advance() {
      const [next] = transition(backupLifecycle, state, { type });
      state = next;
      yield* Effect.log("BACKUP_STATE", state.value);
    });

  const ctl = (action: string, unit: string) =>
    backupControl(shell, action, unit);

  const staged =
    input.archiveRoot === undefined
      ? []
      : [`${archiveRootFlag}${input.archiveRoot}`];

  const script = (action: string, ...args: readonly string[]) =>
    must(shell, [
      "python3",
      "-c",
      backupScript,
      action,
      input.dataRoot,
      input.backupRoot,
      ...args,
      ...staged,
    ]);

  const resume = startMailbox(shell).pipe(
    Effect.ensuring(restartMaintenanceTimers(shell)),
    Effect.andThen(script("disarm"))
  );

  const memory = (moment: string) =>
    bounded("cgroup", stepLimit, script("cgroup")).pipe(
      Effect.flatMap((report) =>
        Effect.log("BACKUP_MEMORY", moment, report.trim())
      ),
      Effect.catchTag("HostError", (failure) =>
        Effect.logWarning("BACKUP_MEMORY_UNAVAILABLE", moment, failure)
      )
    );

  yield* Effect.log(
    (yield* bounded(
      "prune-staging",
      stagingCleanupLimit,
      script("prune-staging")
    )).trim()
  );

  const [elapsed, preflight] = yield* Effect.timed(
    bounded(
      "preflight",
      preflightLimit,
      script(
        "preflight",
        ...(input.target === "cells" ? [] : ["--mailbox-epochs"])
      )
    )
  );

  yield* Effect.log(
    preflight.trim(),
    `elapsedMs=${Duration.toMillis(elapsed)}`
  );

  const trees = yield* Schema.decodeEffect(Snapshot)(
    preflight.trim().replace(/^BACKUP_PREFLIGHT_PASSED /u, "")
  );

  const selection =
    trees.celld.omitEpochs === true && input.target !== "cells"
      ? ["--mailbox-epochs"]
      : [];

  const sourceBytes = trees.celld.bytes + trees.seaweedfs.bytes;

  const precopy =
    selection.length > 0 ? precopyMaxLimit : precopyLimit(sourceBytes);

  if (input.target !== "cells" && selection.length === 0) {
    yield* Effect.logWarning(
      "BACKUP_EPOCHS_FULL",
      `reason=${trees.celld.epochPolicy ?? "unavailable"}`
    );
  }

  yield* Effect.log(
    "BACKUP_PRECOPY_LIMIT",
    `bytes=${sourceBytes}`,
    `limitMs=${Duration.toMillis(precopy)}`
  );
  yield* ctl("is-active", storeService);
  yield* ctl("is-active", nodeService);
  const began = yield* Clock.currentTimeMillis;
  yield* Effect.acquireUseRelease(
    bounded("stage", stepLimit, script("stage")).pipe(
      Effect.map((path) => path.trim())
    ),
    (staging) =>
      Effect.gen(function* stagedBackup() {
        const copied = yield* phase(
          "precopy",
          bounded(
            "precopy",
            precopy,
            script(
              "precopy",
              staging,
              String(precopyAlarmSeconds(precopy)),
              ...selection
            )
          ),
          precopyBudget(precopy)
        );

        const counts =
          /^BACKUP_EPOCHS_LIVE omittedEpochs=\d+ unclearMailboxes=\d+ temporaryEpochs=\d+ vanishedMailboxes=\d+$/mu.exec(
            copied
          );

        if (counts !== null) {
          yield* Effect.log(counts[0]);
        }

        const insurance =
          /^BACKUP_EPOCHS_INSURANCE reason=(?:complete|space|time|vanished|error) generations=\d+ bytes=\d+ elapsedNs=\d+$/mu.exec(
            copied
          );

        if (insurance !== null) {
          yield* Effect.log(insurance[0]);
        }

        yield* checkpoint("ready");
        yield* memory("before-stop");

        const armed = yield* bounded(
          "arm",
          stepLimit,
          shell.exec([
            "python3",
            "-c",
            backupScript,
            "arm",
            input.dataRoot,
            input.backupRoot,
            staging,
            input.target ?? "mailbox",
            ...staged,
          ])
        );

        yield* Effect.log(armed.stdout.trim());

        yield* Effect.succeed(armed).pipe(
          Effect.filterOrFail(
            (result) => result.code === 0,
            () =>
              new HostError({
                operation: "arm",
                reason:
                  "Backup could not arm early-stop recovery; mailbox left running. Inspect backup unit age and the restart marker before retrying.",
              })
          )
        );

        const stoppedAt = yield* Clock.currentTimeMillis;

        const captured = yield* Effect.gen(function* quiesce() {
          yield* phase(
            "stop-maintenance-timers",
            Effect.all(maintenanceTimers.map((unit) => ctl("stop", unit)))
          );
          yield* phase("stop-node", ctl("stop", nodeService));
          yield* phase("stop-store", ctl("stop", storeService));
          yield* checkpoint("stopped");

          const report = yield* phase(
            "snapshot",
            bounded(
              "snapshot",
              snapshotLimit,
              script("snapshot", staging, ...selection)
            ),
            snapshotBudget
          );

          yield* Effect.log(report.trim());
          yield* checkpoint("copied");
          yield* resume;
          yield* checkpoint("started");

          return report;
        }).pipe(
          Effect.onError(() =>
            Effect.gen(function* recover() {
              yield* checkpoint("failed");
              yield* resume;
              yield* checkpoint("recovered");
            }).pipe(
              Effect.catchTag("HostError", (error) =>
                Effect.logError("BACKUP_RECOVERY_FAILED", error)
              ),
              Effect.uninterruptible
            )
          )
        );

        yield* Effect.log(
          "BACKUP_STOP_MS",
          (yield* Clock.currentTimeMillis) - stoppedAt
        );

        const cells = input.target === "cells";

        const gate = cells
          ? yield* settle(shell, input.healthUrl, settleFor).pipe(
              Effect.as(null)
            )
          : yield* phase(
              "settle",
              publishGate(
                script("publish-gate", staging, input.healthUrl ?? "")
              )
            );

        const stream = (action: string, ...args: readonly string[]) =>
          script(
            action,
            staging,
            ...args,
            ...(cells ? [] : ["--guard-publish"])
          );

        const gzipTest = (step: string, path: string) =>
          cells
            ? must(shell, [...idleCommand, "gzip", "-t", path])
            : stream(step, path);

        yield* Effect.gen(function* publish() {
          yield* memory("publish-start");

          const snapshot = yield* Schema.decodeEffect(Snapshot)(
            captured.trim().replace(/^BACKUP_SNAPSHOT_CAPTURED /u, "")
          );

          const snapshotBytes = snapshot.celld.bytes + snapshot.seaweedfs.bytes;
          const pack = packLimit(snapshotBytes);
          yield* Effect.log(
            "BACKUP_PACK_LIMIT",
            `bytes=${snapshotBytes}`,
            `limitMs=${Duration.toMillis(pack)}`
          );

          const reportPauses = cells
            ? Effect.void
            : bounded(
                "pack-pauses",
                Duration.seconds(10),
                script("pack-pauses", staging)
              ).pipe(
                Effect.map((value) => value.trim()),
                Effect.map((value) =>
                  /^\d+$/u.test(value) ? value : "unknown"
                ),
                Effect.catchTag("HostError", () => Effect.succeed("unknown")),
                Effect.flatMap((count) =>
                  Effect.log("BACKUP_PACK", `pauses=${count}`)
                )
              );

          const packed = yield* bounded("pack", pack, stream("pack")).pipe(
            Effect.ensuring(reportPauses)
          );

          const bytes = yield* Schema.decodeEffect(ArchiveBytes)(packed.trim());

          const transfer = transferLimit(bytes);

          yield* bounded(
            "local-gzip-test",
            transfer,
            gzipTest(
              "local-gzip-test",
              localArchivePath(staging, input.archiveRoot)
            )
          );

          const pending = yield* Schema.decodeEffect(PendingName)(
            (yield* bounded(
              "share-open",
              stepLimit,
              script("share-open")
            )).trim()
          );

          yield* bounded("share-copy", transfer, stream("share-copy", pending));
          yield* bounded(
            "share-manifest",
            stepLimit,
            script(
              "share-manifest",
              staging,
              pending,
              input.version,
              input.commit,
              ...(gate === null ? [] : [JSON.stringify(gate)])
            )
          );

          const name = yield* Schema.decodeEffect(BackupName)(
            (yield* bounded(
              "share-commit",
              stepLimit,
              script("share-commit", pending)
            )).trim()
          );

          yield* checkpoint("published");
          yield* bounded(
            "share-verify",
            transfer,
            stream("share-verify", name)
          );
          yield* bounded(
            "share-gzip-test",
            transfer,
            gzipTest(
              "share-gzip-test",
              `${input.backupRoot}/${name}/mailbox.tar.gz`
            )
          );
          yield* checkpoint("verified");
          yield* bounded(
            "cleanup",
            stagingCleanupLimit,
            script("cleanup", staging, name)
          );
          yield* Effect.log("BACKUP_PUBLISHED", name);

          const retained = yield* bounded(
            "retention",
            stepLimit,
            shell.exec([
              "python3",
              "-c",
              backupScript,
              "retention",
              input.dataRoot,
              input.backupRoot,
              name,
              ...staged,
            ])
          ).pipe(
            Effect.catchTag("HostError", () =>
              Effect.succeed({ code: 1, stdout: "" })
            )
          );

          yield* Effect.log(retained.stdout.trim());

          if (retained.code !== 0) {
            yield* Effect.logWarning(
              "BACKUP_RETENTION_ALARM reason=error kept=0 wouldRemove=0"
            );
          }

          yield* checkpoint("retained");
        }).pipe(
          Effect.tapError(() => checkpoint("abandoned")),
          Effect.ensuring(memory("publish-end"))
        );
        yield* Effect.log(
          "BACKUP_DURATION_MS",
          (yield* Clock.currentTimeMillis) - began
        );
      }),
    (staging) =>
      bounded(
        "cleanup-staging",
        stagingCleanupLimit,
        script("cleanup-staging", staging)
      ).pipe(Effect.orDie)
  );
});
