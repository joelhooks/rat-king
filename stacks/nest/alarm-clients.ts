import { Effect, FileSystem, Schema } from "effect";

import type { AlarmReadingValue } from "./alarm-config.ts";
import { Sha } from "./ship-config.ts";

export const CLIENT_DRIFT_MS = 1_800_000;

export const CLIENT_VERSIONS_STALE_MS = 900_000;

export const CLIENT_HOLD_STREAK = 2;

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ClientHost = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u)
);

export const ClientStatus = Schema.Literals([
  "ok",
  "ahead",
  "pending",
  "deferred",
  "unreachable",
  "refused",
  "held",
  "rolled-back",
]);

export type ClientStatusValue = typeof ClientStatus.Type;

const Reason = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(/^[^\p{Cc}]+$/u)
);

export const ClientHostVersion = Schema.Struct({
  heldReason: Schema.optionalKey(Reason),
  host: ClientHost,
  sha: Schema.NullOr(Sha),
  since: Millis,
  status: ClientStatus,
  target: Sha,
});

export type ClientHostVersionValue = typeof ClientHostVersion.Type;

export const ClientVersions = Schema.Struct({
  generatedAt: Millis,
  hosts: Schema.Array(ClientHostVersion),
  target: Sha,
  version: Schema.Literal(1),
  window: Schema.optionalKey(Schema.NullOr(Reason)),
});

export type ClientVersionsValue = typeof ClientVersions.Type;

export const ClientVersionsFact = Schema.Union([
  Schema.Literals(["missing", "unreadable"]),
  ClientVersions,
]);

export type ClientVersionsFactValue = typeof ClientVersionsFact.Type;

export const ClientHolds = Schema.Record(
  ClientHost,
  Schema.Struct({
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    target: Sha,
  })
);

export type ClientHoldsValue = typeof ClientHolds.Type;

const badStatuses: ReadonlySet<ClientStatusValue> = new Set([
  "held",
  "refused",
  "rolled-back",
]);

const cleanStatuses: ReadonlySet<ClientStatusValue> = new Set(["ok", "ahead"]);

const isSnapshot = Schema.is(ClientVersions);

const short = (sha: string) => sha.slice(0, 7);

export const trackClientHolds = (
  prior: ClientHoldsValue | undefined,
  fact: ClientVersionsFactValue | "off" | undefined
): ClientHoldsValue | undefined => {
  if (!isSnapshot(fact)) {
    return prior;
  }

  const reported = new Map(fact.hosts.map((host) => [host.host, host]));

  const next: Record<string, ClientHoldsValue[string]> = Object.fromEntries(
    Object.entries(prior ?? {}).filter(([name]) => {
      const host = reported.get(name);

      return host === undefined || !cleanStatuses.has(host.status);
    })
  );

  for (const host of fact.hosts) {
    const before = prior?.[host.host];

    if (badStatuses.has(host.status)) {
      if (before === undefined) {
        next[host.host] = { count: 1, target: host.target };
      } else if (before.target !== host.target) {
        next[host.host] = { count: before.count + 1, target: host.target };
      }
    }
  }

  return Object.keys(next).length === 0 && prior === undefined
    ? undefined
    : next;
};

export const behindTarget = (
  host: ClientHostVersionValue,
  target: string
): boolean => host.status !== "ahead" && host.sha !== target;

const reasonSuffix = (host: ClientHostVersionValue) =>
  host.heldReason === undefined ? "" : ` (${host.heldReason})`;

const driftEvidence = (
  snapshot: ClientVersionsValue,
  holds: ClientHoldsValue | undefined,
  now: number
) =>
  snapshot.hosts.flatMap((host) => {
    const found: string[] = [];

    if (
      (snapshot.window ?? null) === null &&
      behindTarget(host, snapshot.target) &&
      now - host.since > CLIENT_DRIFT_MS
    ) {
      found.push(
        `${host.host} behind ${short(snapshot.target)} for ${Math.floor((now - host.since) / 60_000)} min (${host.status})${reasonSuffix(host)}`
      );
    }

    const streak = holds?.[host.host]?.count ?? 0;

    if (streak >= CLIENT_HOLD_STREAK) {
      found.push(
        `${host.host} held or refused on ${streak} targets in a row, now ${host.status}${reasonSuffix(host)}`
      );
    }

    return found;
  });

export const clientDriftReading = (
  fact: ClientVersionsFactValue | "off" | undefined,
  holds: ClientHoldsValue | undefined,
  now: number
): AlarmReadingValue => {
  if (fact === undefined || fact === "off") {
    return { status: "off" };
  }

  if (fact === "missing") {
    return { evidence: "client-versions.json missing", status: "unknown" };
  }

  if (fact === "unreadable") {
    return { evidence: "client-versions.json unreadable", status: "unknown" };
  }

  if (now - fact.generatedAt > CLIENT_VERSIONS_STALE_MS) {
    return {
      evidence: `client-versions.json is ${Math.floor((now - fact.generatedAt) / 60_000)} min old`,
      status: "unknown",
    };
  }

  const evidence = driftEvidence(fact, holds, now);

  return evidence.length === 0
    ? { status: "ok" }
    : { evidence: evidence.join("; "), severity: "warn", status: "firing" };
};

export const clientsLine = (
  fact: ClientVersionsFactValue | "off" | undefined,
  now: number
): string | undefined => {
  if (fact === undefined || fact === "off") {
    return undefined;
  }

  if (fact === "missing" || fact === "unreadable") {
    return `clients: unknown (client-versions.json ${fact})`;
  }

  const age = now - fact.generatedAt;

  const stale =
    age > CLIENT_VERSIONS_STALE_MS
      ? `stale ${Math.floor(age / 60_000)} min; `
      : "";

  const hosts = fact.hosts
    .map((host) => `${host.host} ${host.status}${reasonSuffix(host)}`)
    .join(", ");

  const window =
    (fact.window ?? null) === null ? "" : `; window ${fact.window}`;

  return `clients: ${stale}T ${short(fact.target)}; ${hosts === "" ? "no hosts" : hosts}${window}`;
};

export const collectClientVersions = Effect.fn("Alarm.collectClientVersions")(
  function* collectClientVersions(file: string) {
    const fs = yield* FileSystem.FileSystem;

    if (!(yield* fs.exists(file))) {
      return "missing" as const;
    }

    return yield* fs
      .readFileString(file)
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(ClientVersions))
        )
      );
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed((): ClientVersionsFactValue => "unreadable")
    )
);

export const readClientVersions = (file: string | undefined) =>
  file === undefined
    ? Effect.succeed<ClientVersionsFactValue | "off">("off")
    : collectClientVersions(file);
