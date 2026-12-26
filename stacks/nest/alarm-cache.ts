import { Schema } from "effect";

import type { AlarmReadingValue } from "./alarm-config.ts";
import type { WakeTarget } from "./alarm-wakes.ts";

export const CACHE_REPEAT_MS = 21_600_000;

const CACHE_SESSIONS = 3;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const CacheBreach = Schema.Struct({
  fullRewrites: Count,
  host: Schema.String,
  hour: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  recipient: Schema.optionalKey(Schema.String),
  rewriteWriteTokens: Schema.optional(Schema.NullOr(Count)),
  session: Schema.String,
  topTrigger: Schema.optional(Schema.NullOr(Schema.String)),
});

export type CacheBreachValue = typeof CacheBreach.Type;

export const addressBreaches = (
  breaches: readonly CacheBreachValue[],
  readers: readonly (typeof WakeTarget.Type)[],
  broadcast: string
): readonly CacheBreachValue[] => {
  const live = readers.filter(({ alive }) => alive !== false);
  const leads = new Set(live.map(({ owner }) => owner));

  return breaches.map((breach) => {
    const reader = live.find(({ session }) => session === breach.session);

    if (reader === undefined) {
      return breach;
    }

    const { name, owner } = reader;

    return {
      ...breach,
      recipient:
        owner === null || owner === broadcast || leads.has(name) ? name : owner,
    };
  });
};

const describe = ({
  fullRewrites,
  host,
  name,
  rewriteWriteTokens = null,
  session,
  topTrigger = null,
}: CacheBreachValue) =>
  [
    `${name ?? session} on ${host}: ${fullRewrites} rebuilds`,
    ...(rewriteWriteTokens === null
      ? []
      : [`${(rewriteWriteTokens / 1_000_000).toFixed(1)}M tokens`]),
    ...(topTrigger === null ? [] : [`mostly after ${topTrigger}`]),
  ].join(", ");

export const cacheReading = (
  breaches: readonly CacheBreachValue[] | null,
  now: number
): AlarmReadingValue => {
  if (breaches === null) {
    return { status: "unknown" };
  }

  const current = [
    ...new Map(
      breaches
        .filter(({ hour }) => now - Date.parse(hour) < CACHE_REPEAT_MS)
        .toSorted((a, b) => a.fullRewrites - b.fullRewrites)
        .map((breach) => [`${breach.host}/${breach.session}`, breach] as const)
    ).values(),
  ].toReversed();

  if (current.length === 0) {
    return { status: "ok" };
  }

  return {
    evidence: `${current.length} Claude session${current.length === 1 ? "" : "s"} rebuilt the whole prompt cache 10 or more times in an hour. ${current
      .slice(0, CACHE_SESSIONS)
      .map(describe)
      .join("; ")}. Find the cause with step 2 of the token-caching skill`,
    recipients: [
      ...new Set(
        current.flatMap(({ recipient }) =>
          recipient === undefined ? [] : [recipient]
        )
      ),
    ],
    severity: "warn",
    status: "firing",
  };
};
