import {
  activationTime,
  unsettledThreshold,
} from "@rat-king/agent-runtime/hosted";
import { DateTime, Effect, Option, Schema } from "effect";

import type { Bindings } from "./bindings.ts";

const hosted = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String))
);

const oldest = Schema.decodeUnknownSync(
  Schema.Struct({
    at: Schema.String,
    kind: Schema.Literals(["admitted", "delivered"]),
  })
);

const evidence = Schema.decodeUnknownSync(
  Schema.Struct({
    episodes: Schema.Int,
    firing: Schema.Int,
    lastFiredAt: Schema.NullOr(Schema.Int),
  })
);

export const unsettledAlarm = (ctx: DurableObjectState, env: Bindings) => {
  const did = ctx.id.name;

  if (
    !env.AGENT ||
    did === undefined ||
    !Option.exists(hosted(env.HOSTED_AGENTS), (names) => names.includes(did))
  ) {
    return null;
  }

  const { sql } = ctx.storage;
  const thresholdMs = unsettledThreshold(env) || 900_000;
  const cutoff = activationTime(env.AGENT_WAKE_SINCE);

  const since =
    cutoff === null ? "" : DateTime.formatIso(DateTime.makeUnsafe(cutoff));

  sql.exec(
    "CREATE TABLE IF NOT EXISTS hosted_age (singleton INTEGER PRIMARY KEY CHECK(singleton=1), firing INTEGER NOT NULL, episodes INTEGER NOT NULL, lastFiredAt INTEGER)"
  );
  sql.exec("INSERT OR IGNORE INTO hosted_age VALUES(1,0,0,NULL)");
  sql.exec(
    "CREATE TABLE IF NOT EXISTS hosted_skips (sender TEXT NOT NULL, tid TEXT NOT NULL, PRIMARY KEY(sender,tid))"
  );

  const observation = (now: number) => {
    const [row] = sql.exec(
      `SELECT
      CASE json_extract(value,'$.current.state') WHEN 'delivered' THEN 'delivered' ELSE 'admitted' END AS kind,
      strftime('%Y-%m-%dT%H:%M:%fZ', CASE json_extract(value,'$.current.state') WHEN 'delivered' THEN json_extract(value,'$.current.recordedAt') ELSE json_extract(value,'$.admission.recordedAt') END) AS at
      FROM messages WHERE json_extract(value,'$.current.state') IN ('accepted','queued','delivered')
      AND at IS NOT NULL
      AND strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(value,'$.admission.recordedAt')) >= ?
      AND NOT EXISTS (SELECT 1 FROM hosted_skips s WHERE s.sender=messages.sender AND s.tid=messages.tid)
      ORDER BY at, kind LIMIT 1`,
      since
    );

    const item = row && oldest(row);
    const ageMs = item ? Math.max(0, now - Date.parse(item.at)) : null;

    return {
      ageMs,
      kind: item?.kind ?? null,
      overdue: ageMs !== null && ageMs >= thresholdMs,
      thresholdMs,
    };
  };

  const history = () =>
    evidence(
      [
        ...sql.exec(
          "SELECT firing,episodes,lastFiredAt FROM hosted_age WHERE singleton=1"
        ),
      ][0]
    );

  const deadline = (now: number, fire: boolean) => {
    const { firing } = history();
    const { ageMs, overdue } = observation(now);

    if (!overdue) {
      if (firing) {
        sql.exec("UPDATE hosted_age SET firing=0 WHERE singleton=1");
      }

      return ageMs === null
        ? Number.POSITIVE_INFINITY
        : now + thresholdMs - ageMs;
    }

    if (!firing) {
      if (!fire) {
        return now;
      }

      sql.exec(
        "UPDATE hosted_age SET firing=1,episodes=episodes+1,lastFiredAt=? WHERE singleton=1",
        now
      );
      Effect.runSync(Effect.logWarning("Hosted mailbox has overdue mail"));
    }

    return Number.POSITIVE_INFINITY;
  };

  return {
    deadline: (now: number, fire: boolean) => {
      try {
        return deadline(now, fire);
      } catch {
        Effect.runSync(
          Effect.logWarning("Hosted mailbox age check unavailable")
        );

        return now + 60_000;
      }
    },
    skip(
      messages: readonly {
        readonly senderDid: string;
        readonly messageId: string;
      }[]
    ) {
      sql.exec(
        `INSERT OR IGNORE INTO hosted_skips
          SELECT m.sender,m.tid FROM json_each(?) AS skipped
          JOIN messages AS m ON m.sender=json_extract(skipped.value,'$.senderDid')
          AND m.tid=json_extract(skipped.value,'$.messageId')`,
        JSON.stringify(messages)
      );
    },
    status(now: number) {
      const { episodes, lastFiredAt } = history();

      return {
        ...observation(now),
        episodes,
        lastFiredAt,
      };
    },
  };
};
