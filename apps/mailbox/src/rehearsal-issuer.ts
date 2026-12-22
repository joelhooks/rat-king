/* oxlint-disable typescript/promise-function-async -- Durable Object RPC methods return the Effect runtime promise directly. */
import { Clock, Effect, flow } from "effect";

import type { Bindings } from "./bindings.ts";
import * as Hosted from "./hosted-worker.ts";
import { issuerStore } from "./issuer-store.ts";
import {
  cellSql,
  planRepair,
  remainingRepairs,
  repairTick,
} from "./rehearsal-standing.ts";
import type { RepairCells } from "./rehearsal-standing.ts";
import { diverge, standing } from "./replica-restore.ts";

export class Issuer extends Hosted.Issuer {
  private readonly cells: RepairCells;
  private readonly sql;
  private readonly repairs;

  constructor(
    ctx: DurableObjectState,
    env: Bindings & { readonly MAILBOX: RepairCells }
  ) {
    super(ctx, env);

    const { watermark } = standing(ctx);

    if (watermark === null) {
      throw new Error("Issuer is not seeded");
    }

    diverge(ctx);
    this.cells = env.MAILBOX;
    this.sql = cellSql(ctx);
    this.repairs = issuerStore(this.sql);
    planRepair(this.sql, watermark);
    void ctx.blockConcurrencyWhile(
      flow(() => this.schedule(), Effect.runPromise)
    );
  }

  private schedule() {
    const { ctx, sql } = this;

    return Effect.gen(function* schedule() {
      if (remainingRepairs(sql) !== 0) {
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.promise(() => ctx.storage.setAlarm(now + 1000));
      }
    });
  }

  private repair() {
    return repairTick(this.sql, this.cells).pipe(
      Effect.flatMap((remaining) =>
        Effect.logInfo("REHEARSAL_STANDING", { remaining })
      ),
      Effect.catchCause(() =>
        Effect.logWarning("REHEARSAL_STANDING_RETRY_PENDING")
      ),
      Effect.andThen(this.schedule()),
      Effect.provide(this.repairs)
    );
  }

  override alarm() {
    return Effect.runPromise(this.repair());
  }

  override drainTickets() {
    return remainingRepairs(this.sql) === 0
      ? super.drainTickets()
      : Effect.runPromise(this.repair());
  }
}
