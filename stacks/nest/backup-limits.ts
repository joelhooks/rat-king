import { Duration } from "effect";

export const snapshotBudgetSeconds = 150;

export const snapshotWarningMs = snapshotBudgetSeconds * 1000 * 0.75;

const snapshotFailureReportingSeconds = 5;

export const snapshotLimit = Duration.seconds(
  snapshotBudgetSeconds + snapshotFailureReportingSeconds
);

export const precopyMaxLimit = Duration.minutes(90);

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

export const precopyRequestedMinutes = (bytes: number) =>
  25 + Math.max(0, Math.ceil(bytes / 1_073_741_824) - 100);

export const precopyLimit = (bytes: number) =>
  Duration.minutes(
    Math.min(
      Duration.toMinutes(precopyMaxLimit),
      precopyRequestedMinutes(bytes)
    )
  );

export const precopyAlarmSeconds = (limit: Duration.Duration) =>
  Duration.toSeconds(limit) - 10;
