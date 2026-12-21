import { Effect, flow } from "effect";

export const standbyAlarm = (ctx: DurableObjectState) =>
  flow(
    () =>
      Effect.promise(ctx.storage.deleteAlarm.bind(ctx.storage, {})).pipe(
        Effect.andThen(
          Effect.logInfo("REPLICA_ALARM_CLEARED", { name: ctx.id.name })
        )
      ),
    Effect.runPromise
  );
