import { restore } from "../../src/replica-restore.ts";
import { tables } from "../../src/replica.ts";
import type { Cell } from "../../src/replica.ts";

export const exercise = (
  ctx: DurableObjectState,
  binding: typeof Cell.Type.binding,
  marker: string
) => {
  const table = {
    AGENT: "agent_loop_meta",
    AUTH_TOKENS: "tokens",
    DESK: "desk_metadata",
    ISSUER: "hosts",
    MAILBOX: "metadata",
  }[binding];

  const { name } = ctx.id;
  const seed = "0000000000000001:0000000000000001";
  const tail = "0000000000000001:0000000000000002";

  const row = (value: string) =>
    binding === "ISSUER" ? [value] : ["marker", value];

  for (const watermark of [seed, tail]) {
    const initial = watermark === seed;

    if (initial && binding === "MAILBOX") {
      continue;
    }

    const data = Object.fromEntries(
      tables[binding].map((key) => {
        const columns = Array.from(
          ctx.storage.sql.exec(`PRAGMA table_info(${key})`),
          (entry) => entry.name
        );

        const rows = key === table ? [row(initial ? "seed" : marker)] : [];

        if (initial && key === "metadata" && name !== undefined) {
          rows.push(["recipient", name]);
        }

        return [
          key,
          {
            columns,
            removed:
              !initial && key === table
                ? [row(binding === "MAILBOX" ? "hydrated" : "seed")]
                : [],
            rows,
          },
        ];
      })
    );

    const body = JSON.stringify({
      binding,
      data,
      name,
      previous: initial ? null : seed,
      watermark,
    });

    restore(ctx, binding, body, watermark);
  }

  const column = binding === "ISSUER" ? "did" : "value";

  return (
    ctx.storage.sql
      .exec(`SELECT count(*) AS count FROM ${table} WHERE ${column}=?`, marker)
      .one().count === 1
  );
};
