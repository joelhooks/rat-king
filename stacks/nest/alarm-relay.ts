import { DateTime, Effect, Schema } from "effect";

import { runCommand } from "../../packages/ratking-client/src/process.ts";
import type { AlarmReadingValue } from "./alarm-config.ts";

export const RELAY_WINDOW = 10;

export const RELAY_FAILURES = 3;

export const RELAY_CLEAN_PASSES = 15;

export const RELAY_STALE_MS = 600_000;

export const RelayUnit = Schema.NonEmptyString.check(
  Schema.isPattern(/^[A-Za-z0-9_.@-]+\.service$/u)
);

export const RelaySettings = Schema.Struct({ unit: RelayUnit });

export type RelaySettingsValue = typeof RelaySettings.Type;

export const RelayPass = Schema.Struct({
  at: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  invocation: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  result: Schema.String.check(Schema.isPattern(/^[a-z][a-z-]{0,39}$/u)),
});

export type RelayPassValue = typeof RelayPass.Type;

export const RelayFact = Schema.Union([
  Schema.Literals(["unreadable", "missing", "running", "never"]),
  RelayPass,
]);

export type RelayFactValue = typeof RelayFact.Type;

export const RelayHistory = Schema.Struct({
  firing: Schema.Boolean,
  passes: Schema.Array(RelayPass).check(Schema.isMaxLength(RELAY_CLEAN_PASSES)),
});

export type RelayHistoryValue = typeof RelayHistory.Type;

const isPass = Schema.is(RelayPass);

const failed = (pass: RelayPassValue) => pass.result !== "success";

export const RELAY_PROPERTIES = [
  "LoadState",
  "ActiveState",
  "InvocationID",
  "Result",
  "InactiveEnterTimestamp",
] as const;

const finished = new Set(["inactive", "failed"]);

const busy = new Set([
  "active",
  "activating",
  "deactivating",
  "reloading",
  "refreshing",
]);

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
    return "running";
  }

  if (!finished.has(active)) {
    return "unreadable";
  }

  const invocation = props.get("InvocationID") ?? "";

  if (invocation === "") {
    return "never";
  }

  const stamp = /^@(?<seconds>\d+)(?:\.\d+)?$/u.exec(
    props.get("InactiveEnterTimestamp") ?? ""
  )?.groups?.seconds;

  const pass = {
    at: Number(stamp ?? Number.NaN) * 1000,
    invocation,
    result: props.get("Result") ?? "",
  };

  return isPass(pass) ? pass : "unreadable";
};

export const collectRelay = Effect.fn("Alarm.collectRelay")(
  function* collectRelay(settings: RelaySettingsValue) {
    const result = yield* runCommand([
      "/usr/bin/systemctl",
      "--system",
      "show",
      "--timestamp=unix",
      ...RELAY_PROPERTIES.map((name) => `--property=${name}`),
      "--",
      settings.unit,
    ]);

    return result.code === 0
      ? relayFactOf(result.stdout)
      : ("unreadable" as const);
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed((): RelayFactValue => "unreadable")
    )
);

export const readRelay = (
  settings: RelaySettingsValue | undefined,
  collect = collectRelay
) =>
  settings === undefined
    ? Effect.succeed<RelayFactValue | "off">("off")
    : collect(settings);

export const trackRelay = (
  prior: RelayHistoryValue | undefined,
  fact: RelayFactValue | "off" | undefined
): RelayHistoryValue | undefined => {
  if (fact === undefined || fact === "off") {
    return undefined;
  }

  const history = prior ?? { firing: false, passes: [] };

  const fresh =
    isPass(fact) && history.passes.at(-1)?.invocation !== fact.invocation;

  const passes = fresh
    ? [...history.passes, fact].slice(-RELAY_CLEAN_PASSES)
    : history.passes;

  const recent = passes.slice(-RELAY_WINDOW).filter(failed).length;

  const clean =
    passes.length >= RELAY_CLEAN_PASSES &&
    passes.slice(-RELAY_CLEAN_PASSES).every((pass) => !failed(pass));

  return {
    firing: recent >= RELAY_FAILURES || (history.firing && !clean),
    passes,
  };
};

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const failingEvidence = (history: RelayHistoryValue) => {
  const recent = history.passes.slice(-RELAY_WINDOW);

  const failures = recent.filter(failed);

  const last = history.passes.findLast(failed);

  const tail =
    last === undefined ? "" : `; last failure ${iso(last.at)} (${last.result})`;

  return `front-desk relay failed ${failures.length} of its last ${recent.length} observed passes${tail}; clears after ${RELAY_CLEAN_PASSES} clean passes in a row`;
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
    return {
      evidence: failingEvidence(history),
      severity: "critical",
      status: "firing",
    };
  }

  if (fact === "missing") {
    return {
      evidence: "front-desk relay unit is not loaded",
      severity: "warn",
      status: "firing",
    };
  }

  if (fact === "unreadable") {
    return {
      evidence: "front-desk relay unit state unreadable",
      status: "unknown",
    };
  }

  const last =
    fact === "running" || fact === "never"
      ? history?.passes.at(-1)?.at
      : fact.at;

  if (last === undefined) {
    return {
      evidence: "no front-desk relay pass observed yet",
      status: "unknown",
    };
  }

  return fact !== "running" && now - last > RELAY_STALE_MS
    ? {
        evidence: `front-desk relay has not finished a pass since ${iso(last)}`,
        severity: "warn",
        status: "firing",
      }
    : { status: "ok" };
};
