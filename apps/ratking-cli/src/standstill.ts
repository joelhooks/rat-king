import { Clock, Effect } from "effect";

const TICK_MS = 1000;

const LATE_MS = 4000;

export const reportStandstill = Effect.gen(function* tick() {
  const before = yield* Clock.currentTimeMillis;
  yield* Effect.sleep(TICK_MS);
  const late = (yield* Clock.currentTimeMillis) - before - TICK_MS;

  if (late >= LATE_MS) {
    yield* Effect.logWarning(`T3 relay stood still ms=${late}`);
  }
}).pipe(Effect.forever);
