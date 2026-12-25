import { Effect } from "effect";

import { checkWakeHealth } from "../../../stacks/nest/alarm-wake-collector.ts";

export const collectWakeHealth = (
  ...args: Parameters<typeof checkWakeHealth>
) => checkWakeHealth(...args).pipe(Effect.map(({ wakes }) => wakes));
