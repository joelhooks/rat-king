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
} from "./replica-classes.ts";

export class Mailbox extends ColdMailbox {
  private readonly cold: { published: boolean };

  constructor(ctx: DurableObjectState, env: Bindings) {
    const { name } = ctx.id;

    const late = { published: name?.includes("late") !== true };

    const get = (key: string) => {
      if (key !== `cold/${name}` || !late.published) {
        return null;
      }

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
                      [1, "marker", "hydrated"],
                      [2, "recipient", name],
                    ]
                  : [],
            },
          ];
        })
      );

      const body = JSON.stringify({
        binding: "MAILBOX",
        data,
        name,
        previous: null,
        watermark: seed,
      });

      return Object.assign(new Response(body), { size: body.length });
    };

    super(ctx, {
      ...env,
      REPLICA: { get: flow(get, Effect.succeed, Effect.runPromise) },
    });
    this.cold = late;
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
