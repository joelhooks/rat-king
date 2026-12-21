import { Effect, flow } from "effect";

import type { Bindings } from "../../src/bindings.ts";
import { Mailbox as ColdMailbox } from "../../src/replica-mailbox.ts";
import { tables } from "../../src/replica.ts";
import { verifyAlarm, exercise } from "./replica-classes.ts";

export class Mailbox extends ColdMailbox {
  constructor(ctx: DurableObjectState, env: Bindings) {
    const { name } = ctx.id;

    const get = (key: string) => {
      if (key !== `cold/${name}`) {
        return null;
      }

      const data = Object.fromEntries(
        tables.MAILBOX.map((table) => {
          const columns = Array.from(
            ctx.storage.sql.exec(`PRAGMA table_info(${table})`),
            (row) => row.name
          );

          return [
            table,
            {
              columns,
              removed: [],
              rows:
                table === "metadata"
                  ? [
                      ["recipient", name],
                      ["marker", "hydrated"],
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
        watermark: "0000000000000001:0000000000000001",
      });

      return Object.assign(new Response(body), { size: body.length });
    };

    super(ctx, {
      ...env,
      REPLICA: { get: flow(get, Effect.succeed, Effect.runPromise) },
    });
    verifyAlarm(ctx, this.alarm);
  }

  exercise(marker: string) {
    return exercise(this.ctx, "MAILBOX", marker);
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
