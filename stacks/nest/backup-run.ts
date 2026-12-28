import { DateTime } from "effect";

import type { AlarmReadingValue } from "./alarm-config.ts";
import type { HealthFacts } from "./health.ts";

const hour = 3_600_000;

const day = 24 * hour;

const grace = 45 * 60_000;

const epochBudget =
  "during the mail stop: full mailbox copies exceeded the time or space budget";

const epochFailed = "during the mail stop: mailbox selection failed";

export const backupFailurePhase = (journal: string) => {
  if (/\bBACKUP_EPOCHS_BUDGET\b/u.test(journal)) {
    return epochBudget;
  }

  if (/\bBACKUP_EPOCHS_FAILED\b/u.test(journal)) {
    return epochFailed;
  }

  if (
    /\bBACKUP_(?:STOP_MS|STATE (?:publishing|verifying|retaining|complete))\b/u.test(
      journal
    )
  ) {
    return "after mail restarted";
  }

  if (
    /\bBACKUP_(?:STATE (?:copying|recovering|startingMailbox)|PHASE stop-|RECOVERY_FAILED)/u.test(
      journal
    )
  ) {
    return "during the mail stop or recovery";
  }

  if (
    /\b(?:BACKUP_STEP_FAILED (?:preflight|precopy|stage|prune-staging|arm)|BACKUP_PRECOPY_LIMIT|Backup could not arm early-stop recovery)\b/u.test(
      journal
    )
  ) {
    return "before stopping mail";
  }

  return "at an unknown stage";
};

const backupAge = (facts: HealthFacts, start: number | null) => {
  const { newest } = facts.backup;

  if (newest !== null) {
    if (
      start !== null &&
      newest.ageHours * hour <=
        DateTime.toEpochMillis(facts.observedAt) - start + 1000
    ) {
      return "newest archive unconfirmed; last good backup age unknown";
    }

    return `newest archive ${newest.ageHours.toFixed(1)} h old`;
  }

  return "backup.newest" in facts.unavailable
    ? "backup age unknown"
    : "no complete backup found";
};

const millis = (value: DateTime.Utc | null) =>
  value === null ? null : DateTime.toEpochMillis(value);

const missingRun = (facts: HealthFacts, due: number, now: number) => {
  const { newest } = facts.backup;

  return newest === null
    ? !("backup.newest" in facts.unavailable)
    : newest.ageHours * hour > now - due;
};

const failed = (result: string) =>
  result !== "" && result !== "success" && result !== "unknown";

const timesOf = (facts: HealthFacts) => {
  const { lastRun } = facts.backup;
  const start = lastRun === null ? null : millis(lastRun.startedAt);
  const end = lastRun === null ? null : millis(lastRun.endedAt);
  const result = lastRun?.result.trim() ?? "";

  return { end, result, start };
};

export const backupRunning = (facts: HealthFacts) => {
  const { end, result, start } = timesOf(facts);

  return !failed(result) && start !== null && (end === null || end < start);
};

const alert = (
  facts: HealthFacts,
  attempt: string,
  reason: string,
  start: number | null
): AlarmReadingValue => {
  const mail =
    facts.health.status === 200
      ? "Mail answering"
      : "Mail health not confirmed";

  const age = backupAge(facts, start);

  const next =
    reason.includes(epochBudget) || reason.includes(epochFailed)
      ? "Check recovery. A second run needs the desk's approval today"
      : "Check the mailbox backup journal and retry after repair";

  return {
    attempt,
    evidence: `${mail}; ${age}. ${reason}. ${next}`,
    severity: "warn",
    status: "firing",
  };
};

export const backupRunReading = (
  facts: HealthFacts | null
): AlarmReadingValue => {
  if (
    facts === null ||
    "backup.lastRun" in facts.unavailable ||
    backupRunning(facts)
  ) {
    return { status: "unknown" };
  }

  const { lastRun, newest } = facts.backup;
  const now = DateTime.toEpochMillis(facts.observedAt);
  const due = Math.floor((now - 10 * hour - grace) / day) * day + 10 * hour;
  const { end, result, start } = timesOf(facts);

  if ((end ?? start ?? 0) < due && missingRun(facts, due, now)) {
    return alert(
      facts,
      `missed:${due}`,
      "No evidence the scheduled backup started, or a restart erased its record",
      null
    );
  }

  if (failed(result)) {
    return alert(
      facts,
      `run:${start ?? end ?? due}`,
      `Backup failed ${lastRun?.failurePhase ?? "at an unknown stage"} (${result})`,
      start
    );
  }

  if (
    start === null ||
    end === null ||
    result !== "success" ||
    newest === null ||
    end < due ||
    newest.ageHours * hour > now - start + 1000
  ) {
    return { status: "unknown" };
  }

  return { status: "ok" };
};

export const backupAlarmFacts = (
  facts: HealthFacts | null,
  saved: {
    readonly status: "ok" | "warn" | "fail";
    readonly backupRunOnly?: boolean;
  } | null
) => ({
  backupRun: backupRunReading(facts),
  digest:
    saved?.backupRunOnly === true ? ("warn" as const) : (saved?.status ?? null),
});
