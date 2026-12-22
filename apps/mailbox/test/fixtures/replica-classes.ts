import { Effect, Clock, flow } from "effect";
import { constant } from "effect/Function";

import { restore } from "../../src/replica-restore.ts";
import { tables } from "../../src/replica.ts";
import type { Cell } from "../../src/replica.ts";

export const verifyAlarm = (
  ctx: DurableObjectState,
  alarm: () => Promise<void>
) => {
  void ctx.blockConcurrencyWhile(
    flow(
      () =>
        Effect.gen(function* checkAlarm() {
          const when = (yield* Clock.currentTimeMillis) + 60_000;
          yield* Effect.promise(
            ctx.storage.setAlarm.bind(ctx.storage, when, {})
          );
          yield* Effect.promise(alarm);

          const next = yield* Effect.promise(
            ctx.storage.getAlarm.bind(ctx.storage, {})
          );

          if (next !== null) {
            return yield* Effect.fail("Standby retained an alarm");
          }

          return yield* Effect.void;
        }),
      Effect.runPromise
    )
  );
};

export const verifyQuiet = (
  ctx: DurableObjectState,
  before: Promise<number | null>
) => {
  void ctx.blockConcurrencyWhile(
    flow(
      () =>
        Effect.gen(function* checkQuiet() {
          const held = yield* Effect.promise(constant(before));

          const next = yield* Effect.promise(
            ctx.storage.getAlarm.bind(ctx.storage, {})
          );

          if (held === null && next !== null) {
            return yield* Effect.fail("Standby armed an alarm");
          }

          return yield* Effect.void;
        }),
      Effect.runPromise
    )
  );
};

const target = {
  AGENT: "agent_loop_meta",
  AUTH_TOKENS: "tokens",
  DESK: "desk_metadata",
  ISSUER: "hosts",
  MAILBOX: "metadata",
};

export const seed = "0000000000000001:0000000000000001";

export const tail = "0000000000000001:0000000000000002";

export const cutBody = (
  ctx: DurableObjectState,
  binding: typeof Cell.Type.binding,
  marker: string,
  watermark: typeof seed | typeof tail
) => {
  const initial = watermark === seed;
  const table = target[binding];

  const row = (value: string) =>
    binding === "ISSUER" ? [1, value] : [1, "marker", value];

  const data = Object.fromEntries(
    tables[binding].map((key) => {
      const columns = [
        "rowid",
        ...Array.from(
          ctx.storage.sql.exec(`PRAGMA table_info(${key})`),
          (entry) => entry.name
        ),
      ];

      return [
        key,
        {
          columns,
          removed:
            !initial && key === table
              ? [row(binding === "MAILBOX" ? "hydrated" : "seed")]
              : [],
          rows: key === table ? [row(initial ? "seed" : marker)] : [],
        },
      ];
    })
  );

  return JSON.stringify({
    binding,
    data,
    name: ctx.id.name,
    previous: initial ? null : seed,
    watermark,
  });
};

export const exercise = (
  ctx: DurableObjectState,
  binding: typeof Cell.Type.binding,
  marker: string
) => {
  for (const watermark of [seed, tail] as const) {
    if (watermark === tail || binding !== "MAILBOX") {
      restore(
        ctx,
        binding,
        cutBody(ctx, binding, marker, watermark),
        watermark
      );
    }
  }

  const column = binding === "ISSUER" ? "did" : "value";

  return (
    ctx.storage.sql
      .exec(
        `SELECT count(*) AS count FROM ${target[binding]} WHERE ${column}=?`,
        marker
      )
      .one().count === 1
  );
};
