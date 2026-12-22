/* oxlint-disable typescript/promise-function-async -- Direct RPC boundary. */
import { Effect, flow } from "effect";
import { constant } from "effect/Function";

import type { Bindings } from "../../src/bindings.ts";
import { Mailbox as ColdMailbox } from "../../src/replica-mailbox.ts";
import { diverge } from "../../src/replica-restore.ts";
import { tables } from "../../src/replica.ts";
import {
  cutBody,
  exercise,
  seed,
  tail,
  verifyAlarm,
  verifyQuiet,
} from "./replica-classes.ts";

const reseeded = "0000000000000001:0000000000000003";

const seedBody = (
  ctx: DurableObjectState,
  marker: string,
  watermark: string
) => {
  const data = Object.fromEntries(
    tables.MAILBOX.map((table) => {
      const columns = [
        "rowid",
        ...Array.from(
          ctx.storage.sql.exec(`PRAGMA table_info(${table})`),
          (row) => row.name
        ),
      ];

      return [
        table,
        {
          columns,
          removed: [],
          rows:
            table === "metadata"
              ? [
                  [1, "marker", marker],
                  [2, "recipient", ctx.id.name],
                ]
              : [],
        },
      ];
    })
  );

  return {
    binding: "MAILBOX",
    data,
    name: ctx.id.name,
    previous: null,
    watermark,
  };
};

const coldBody = (ctx: DurableObjectState) => {
  const { data, ...cell } = seedBody(ctx, "hydrated", seed);
  const { messages, ...others } = data;

  if (messages === undefined || ctx.id.name?.includes("stale") !== true) {
    return JSON.stringify({ ...cell, data });
  }

  return JSON.stringify({
    ...cell,
    data: ctx.id.name.includes("column")
      ? {
          ...others,
          messages: { ...messages, columns: messages.columns.slice(0, -1) },
        }
      : others,
  });
};

export class Mailbox extends ColdMailbox {
  private readonly cold: { published: boolean };

  constructor(ctx: DurableObjectState, env: Bindings) {
    const { name } = ctx.id;
    const before = ctx.storage.getAlarm();

    const late = { published: name?.includes("late") !== true };

    const get = (key: string) => {
      if (key !== `cold/${name}` || !late.published) {
        return null;
      }

      const body = coldBody(ctx);

      return Object.assign(new Response(body), { size: body.length });
    };

    super(
      ctx,
      {
        ...env,
        REPLICA: { get: flow(get, Effect.succeed, Effect.runPromise) },
      },
      name?.includes("activated") === true ? diverge : undefined
    );
    this.cold = late;
    verifyQuiet(ctx, before);
    verifyAlarm(ctx, this.alarm);
  }

  exercise(marker: string) {
    return exercise(this.ctx, "MAILBOX", marker);
  }

  late(rehearsed: boolean, delta: boolean) {
    const read = () => Effect.promise(constant(this.replicaStatus));

    return Effect.gen({ self: this }, function* seededLate() {
      const before = yield* read();

      if (rehearsed) {
        diverge(this.ctx);
      }

      this.cold.published = true;

      if (delta) {
        const body = cutBody(this.ctx, "MAILBOX", "late", tail);
        yield* Effect.promise(constant(this.restore(body, tail)));
      }

      return { after: yield* read(), before };
    }).pipe(Effect.runPromise);
  }

  bodies(marker: string) {
    return {
      delta: cutBody(this.ctx, "MAILBOX", marker, tail),
      reseed: JSON.stringify(seedBody(this.ctx, marker, reseeded)),
    };
  }

  probe() {
    const [row] = this.ctx.storage.sql.exec<{ value: string }>(
      "SELECT value FROM metadata WHERE key='marker'"
    );

    this.ctx.storage.sql.exec(
      "UPDATE metadata SET value='visited' WHERE key='marker'"
    );

    return row?.value ?? "missing";
  }
}
