import { Duration } from "effect";

export const snapshotBudgetSeconds = 240;

export const BUDGET_WARNING = 0.75;

export interface PhaseBudget {
  readonly ms: number;
  readonly warning: string;
}

export const snapshotBudget: PhaseBudget = {
  ms: snapshotBudgetSeconds * 1000,
  warning: "BACKUP_SNAPSHOT_CAPACITY",
};

const snapshotFailureReportingSeconds = 5;

export const snapshotLimit = Duration.seconds(
  snapshotBudgetSeconds + snapshotFailureReportingSeconds
);

export const precopyMaxLimit = Duration.minutes(90);

export const backupRunHours = 10;

export const armSlack = Duration.minutes(20);

const serviceStopRestartReserve = Duration.seconds(505);

export const stopRestartLimit = Duration.sum(
  serviceStopRestartReserve,
  snapshotLimit
);

export const backupStopBudgetMs =
  Duration.toMillis(precopyMaxLimit) +
  Duration.toMillis(armSlack) +
  Duration.toMillis(stopRestartLimit);

export const precopyLimit = (bytes: number) =>
  Duration.minutes(
    Math.min(
      Duration.toMinutes(precopyMaxLimit),
      25 + Math.max(0, Math.ceil(bytes / 1_073_741_824) - 100)
    )
  );

export const precopyAlarmSeconds = (limit: Duration.Duration) =>
  Duration.toSeconds(limit) - 10;

export const precopyBudget = (limit: Duration.Duration): PhaseBudget => ({
  ms: Duration.toMillis(limit),
  warning: "BACKUP_PRECOPY_CAPACITY",
});
