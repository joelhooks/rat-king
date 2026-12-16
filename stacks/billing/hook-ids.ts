import { Config, Effect, Schema } from "effect";

import { HookId } from "../../apps/billing-ingress/hook-contracts.ts";

export const HookIds = Schema.Array(HookId).check(
  Schema.isMinLength(1),
  Schema.makeFilter((ids) => new Set(ids).size === ids.length, {
    expected: "unique hook ids",
  })
);

export const hookIds = Config.String("RAT_KING_HOOK_IDS").pipe(
  Effect.flatMap((text) =>
    Schema.decodeUnknownEffect(HookIds)(text.split(",").map((id) => id.trim()))
  )
);
