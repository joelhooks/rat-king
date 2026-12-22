import { DateTime, Effect, Schema } from "effect";

import { runCommand } from "../../packages/ratking-client/src/process.ts";
import type { CommandResult } from "../../packages/ratking-client/src/process.ts";
import type { AlarmReadingValue } from "./alarm-config.ts";

export const RELAY_WINDOW = 10;

export const RELAY_FAILURES = 3;

export const RELAY_CLEAN_PASSES = 15;

export const RELAY_STALE_MS = 600_000;

export const RELAY_HUNG_MS = 300_000;

export const RELAY_UNREADABLE_MS = 600_000;

export const RELAY_LOOK_AGAIN_MS = 2000;

export const RELAY_LOOK_LIMIT_MS = 10_000;

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const RelayUnit = Schema.NonEmptyString.check(
  Schema.isPattern(/^[A-Za-z0-9_.@-]+\.service$/u)
);

export const RelaySettings = Schema.Struct({ unit: RelayUnit });

export type RelaySettingsValue = typeof RelaySettings.Type;

export const RelayPass = Schema.Struct({
  at: Millis,
  invocation: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  result: Schema.String.check(Schema.isPattern(/^[a-z][a-z-]{0,39}$/u)),
});

export type RelayPassValue = typeof RelayPass.Type;

export const RelayRunning = Schema.Struct({ startedAt: Millis });

export const RelayFact = Schema.Union([
  Schema.Literals(["unreadable", "missing", "never"]),
  RelayRunning,
  RelayPass,
]);

export type RelayFactValue = typeof RelayFact.Type;

export const RelayHistory = Schema.Struct({
  firing: Schema.Boolean,
  passes: Schema.Array(RelayPass).check(Schema.isMaxLength(RELAY_CLEAN_PASSES)),
  unfinished: Schema.optionalKey(
    Schema.Struct({ seen: Millis, since: Millis })
  ),
  unreadableSince: Schema.optionalKey(Millis),
});

export type RelayHistoryValue = typeof RelayHistory.Type;

const isPass = Schema.is(RelayPass);

const isRunning = Schema.is(RelayRunning);

const failed = (pass: RelayPassValue) => pass.result !== "success";

export const RELAY_PROPERTIES = [
  "LoadState",
  "ActiveState",
  "InvocationID",
  "Result",
  "InactiveEnterTimestamp",
  "InactiveExitTimestamp",
] as const;

const finished = new Set(["inactive", "failed"]);

const busy = new Set([
  "active",
  "activating",
  "deactivating",
  "reloading",
  "refreshing",
]);

const unixMillis = (value: string | undefined) => {
  const seconds = /^@(?<seconds>\d+)(?:\.\d+)?$/u.exec(value ?? "")?.groups
    ?.seconds;

  return seconds === undefined ? Number.NaN : Number(seconds) * 1000;
};

export const relayFactOf = (text: string): RelayFactValue => {
  const props = new Map(
    text
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const at = line.indexOf("=");

        return [line.slice(0, at), line.slice(at + 1).trim()] as const;
      })
  );

  const load = props.get("LoadState");

  const active = props.get("ActiveState") ?? "";

  if (load === undefined) {
    return "unreadable";
  }

  if (load !== "loaded") {
    return "missing";
  }

  if (busy.has(active)) {
    const running = {
      startedAt: unixMillis(props.get("InactiveExitTimestamp")),
    };

    return isRunning(running) ? running : "unreadable";
  }

  if (!finished.has(active)) {
    return "unreadable";
  }

  const invocation = props.get("InvocationID") ?? "";

  if (invocation === "") {
    return "never";
  }

  const pass = {
    at: unixMillis(props.get("InactiveEnterTimestamp")),
    invocation,
    result: props.get("Result") ?? "",
  };

  return isPass(pass) ? pass : "unreadable";
};

export const relayCommand = (
  settings: RelaySettingsValue
): readonly [string, ...string[]] => [
  "/usr/bin/systemctl",
  "--system",
  "show",
  "--timestamp=unix",
  ...RELAY_PROPERTIES.map((name) => `--property=${name}`),
  "--",
  settings.unit,
];

export const collectRelayWith =
  <E, R>(
    run: (
      argv: readonly [string, ...string[]]
    ) => Effect.Effect<CommandResult, E, R>
  ) =>
  (settings: RelaySettingsValue) => {
    const look = run(relayCommand(settings)).pipe(
      Effect.map((result): RelayFactValue =>
        result.code === 0 ? relayFactOf(result.stdout) : "unreadable"
      ),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed((): RelayFactValue => "unreadable")
    );

    const settle = (running: RelayFactValue) =>
      Effect.sleep(RELAY_LOOK_AGAIN_MS).pipe(
        Effect.andThen(look),
        Effect.repeat({
          while: (fact) => isRunning(fact) || fact === "unreadable",
        }),
        Effect.timeout(RELAY_LOOK_LIMIT_MS),
        Effect.orElseSucceed(() => running)
      );

    return look.pipe(
      Effect.flatMap((fact) =>
        isRunning(fact) ? settle(fact) : Effect.succeed(fact)
      ),
      Effect.withSpan("Alarm.collectRelay")
    );
  };

export const collectRelay = collectRelayWith((argv) => runCommand(argv));

export const readRelay = (
  settings: RelaySettingsValue | undefined,
  collect = collectRelay
) =>
  settings === undefined
    ? Effect.succeed<RelayFactValue | "off">("off")
    : collect(settings);

const unreadableSince = (
  prior: RelayHistoryValue | undefined,
  fact: RelayFactValue,
  now: number
) => {
  if (fact !== "unreadable") {
    return {};
  }

  return { unreadableSince: prior?.unreadableSince ?? now };
};

const unfinished = (
  prior: RelayHistoryValue["unfinished"],
  fact: RelayFactValue,
  now: number
) => {
  if (isRunning(fact)) {
    const watched = prior !== undefined && now - prior.seen <= RELAY_STALE_MS;

    return { unfinished: { seen: now, since: watched ? prior.since : now } };
  }

  return fact === "unreadable" && prior !== undefined
    ? { unfinished: prior }
    : {};
};

export const trackRelay = (
  prior: RelayHistoryValue | undefined,
  fact: RelayFactValue | "off" | undefined,
  now: number
): RelayHistoryValue | undefined => {
  if (fact === undefined || fact === "off") {
    return undefined;
  }

  const passes =
    isPass(fact) && prior?.passes.at(-1)?.invocation !== fact.invocation
      ? [...(prior?.passes ?? []), fact].slice(-RELAY_CLEAN_PASSES)
      : (prior?.passes ?? []);

  const recent = passes.slice(-RELAY_WINDOW).filter(failed).length;

  const clean =
    passes.length >= RELAY_CLEAN_PASSES &&
    passes.slice(-RELAY_CLEAN_PASSES).every((pass) => !failed(pass));

  return {
    firing: recent >= RELAY_FAILURES || (prior?.firing === true && !clean),
    passes,
    ...unfinished(prior?.unfinished, fact, now),
    ...unreadableSince(prior, fact, now),
  };
};

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const critical = (evidence: string): AlarmReadingValue => ({
  evidence,
  severity: "critical",
  status: "firing",
});

const warn = (evidence: string): AlarmReadingValue => ({
  evidence,
  severity: "warn",
  status: "firing",
});

const failingEvidence = (history: RelayHistoryValue) => {
  const recent = history.passes.slice(-RELAY_WINDOW);

  const failures = recent.filter(failed);

  const last = history.passes.findLast(failed);

  const tail =
    last === undefined ? "" : `; last failure ${iso(last.at)} (${last.result})`;

  return `front-desk relay failed ${failures.length} of its last ${recent.length} observed passes${tail}; clears after ${RELAY_CLEAN_PASSES} clean passes in a row`;
};

const unreadableReading = (
  history: RelayHistoryValue | undefined,
  now: number
): AlarmReadingValue => {
  const since = history?.unreadableSince;

  return since !== undefined && now - since >= RELAY_UNREADABLE_MS
    ? warn(`front-desk relay unit state unreadable since ${iso(since)}`)
    : { evidence: "front-desk relay unit state unreadable", status: "unknown" };
};

const runningReading = (
  startedAt: number,
  since: number | undefined,
  now: number
): AlarmReadingValue => {
  if (now - startedAt > RELAY_HUNG_MS) {
    return critical(
      `front-desk relay run started ${iso(startedAt)} is still running`
    );
  }

  return since !== undefined && now - since > RELAY_STALE_MS
    ? critical(
        `no finished front-desk relay run seen since ${iso(since)}; it was running at every readable check, so its results are unknown`
      )
    : { status: "ok" };
};

export const relayReading = (
  fact: RelayFactValue | "off" | undefined,
  history: RelayHistoryValue | undefined,
  now: number
): AlarmReadingValue => {
  if (fact === undefined || fact === "off") {
    return { status: "off" };
  }

  if (history?.firing === true) {
    return critical(failingEvidence(history));
  }

  if (isRunning(fact)) {
    return runningReading(fact.startedAt, history?.unfinished?.since, now);
  }

  if (fact === "missing") {
    return warn("front-desk relay unit is not loaded");
  }

  if (fact === "unreadable") {
    return unreadableReading(history, now);
  }

  const last = fact === "never" ? history?.passes.at(-1)?.at : fact.at;

  if (last === undefined) {
    return {
      evidence: "no front-desk relay pass observed yet",
      status: "unknown",
    };
  }

  return now - last > RELAY_STALE_MS
    ? critical(
        `front-desk relay has not finished a pass since ${iso(last)}, so no front-desk pages are going out`
      )
    : { status: "ok" };
};
